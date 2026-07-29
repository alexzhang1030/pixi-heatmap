import type {
  AggregateJob,
  AggregateResult,
  AggregationStrategy,
  AutoMaxCalibrationRequest,
  AutoMaxCalibrationResult,
} from "./protocol"
import type { AggregationStats } from "../aggregate"

/** Immutable aggregation request captured by the owner at submission time. */
export type AggregateJobInput = Readonly<{
  /** Copied (x, y, weight) triples, count entries. */
  data: Float32Array
  count: number
  cellSize: number
  strategy: AggregationStrategy
  minimumRawMix: number
  width: number
  height: number
  calibration: AutoMaxCalibrationRequest | null
  kind: "full" | "append"
  start: number
  /** store.count covered by this job — the tail cursor it advances to. */
  end: number
  generation: number
  sourceVersion: number
  configKey: string
}>

export type AggregateCallback = (
  out: Float32Array,
  count: number,
  request: AggregateJobInput,
  stats: AggregationStats,
  calibration: AutoMaxCalibrationResult | null,
) => void

/**
 * Creates the bundled aggregation worker. Returns null when workers are
 * unavailable or the URL cannot be resolved by the host bundler — callers
 * fall back to inline aggregation on the main thread.
 */
export function createHeatmapWorker(): Worker | null {
  if (typeof Worker === "undefined") return null

  try {
    return new Worker(new URL("./worker/heatmap-worker.mjs", import.meta.url), {
      type: "module",
    })
  } catch {
    return null
  }
}

interface InflightJob {
  id: number
  onDone: AggregateCallback
  request: AggregateJobInput
}

const DEFAULT_MAX_POOL_BYTES = 64 * 1024 * 1024

/**
 * In-place worker client: each job transfers one buffer sized for its maximum
 * output, and the worker transfers that buffer back with the compacted result.
 * It owns one in-flight request; the layer retains desired coverage and
 * retries after the current result lands.
 */
export class WorkerAggregator {
  private readonly _worker: Worker
  private readonly _onError: () => void
  private readonly _maxPoolBytes: number
  private readonly _pool: ArrayBuffer[] = []
  private _poolBytes = 0
  private _inflight: InflightJob | null = null
  private _nextId = 1
  private _failed = false

  constructor(
    worker: Worker,
    onError: () => void = () => {},
    maxPoolBytes = DEFAULT_MAX_POOL_BYTES,
  ) {
    this._worker = worker
    this._onError = onError
    this._maxPoolBytes = Number.isFinite(maxPoolBytes)
      ? Math.max(0, maxPoolBytes)
      : DEFAULT_MAX_POOL_BYTES
    this._worker.addEventListener(
      "message",
      (event: MessageEvent<AggregateResult>) => this._handleResult(event.data),
    )
    this._worker.addEventListener("error", () => this._fail())
  }

  get busy(): boolean {
    return this._inflight !== null
  }

  submit(job: AggregateJobInput, onDone: AggregateCallback): boolean {
    if (this._failed || this._inflight) return false

    return this._run(job, onDone)
  }

  dispose(): void {
    this._failed = true
    this._worker.terminate()
    this._pool.length = 0
    this._poolBytes = 0
    this._inflight = null
  }

  private _run(job: AggregateJobInput, onDone: AggregateCallback): boolean {
    if (job.count <= 0) return false

    const request = Object.freeze({
      ...job,
      calibration: job.calibration
        ? Object.freeze({
            ...job.calibration,
            radii: Object.freeze([...job.calibration.radii]),
          })
        : null,
    }) as AggregateJobInput
    const bufferByteLength =
      request.count * 3 * 4 * (request.strategy === "continuous" ? 2 : 1)
    const buffer = this._take(bufferByteLength)

    new Float32Array(buffer, 0, request.count * 3).set(
      request.data.subarray(0, request.count * 3),
    )
    const id = this._nextId++

    this._inflight = { id, onDone, request }

    const message: AggregateJob = {
      type: "aggregate",
      id,
      buffer,
      count: request.count,
      cellSize: request.cellSize,
      strategy: request.strategy,
      minimumRawMix: request.minimumRawMix,
      width: request.width,
      height: request.height,
      calibration: request.calibration
        ? {
            ...request.calibration,
            radii: [...request.calibration.radii],
          }
        : null,
    }

    try {
      this._worker.postMessage(message, [buffer])
    } catch {
      this._store(buffer)
      this._inflight = null
      this._fail()

      return false
    }

    return true
  }

  private _handleResult(result: AggregateResult): void {
    if (this._failed || result.type !== "result") return

    const inflight = this._inflight
    const buffer = result.buffer
    const hasBuffer = buffer instanceof ArrayBuffer

    const maxResultCount = inflight
      ? inflight.request.count *
        (inflight.request.strategy === "continuous" ? 2 : 1)
      : 0
    const validResult =
      inflight !== null &&
      result.id === inflight.id &&
      Number.isSafeInteger(result.count) &&
      result.count >= 0 &&
      result.count <= maxResultCount &&
      hasBuffer &&
      isValidAggregationStats(result.stats) &&
      isValidAutoMaxCalibration(result.calibration) &&
      result.count * 3 * 4 <= buffer.byteLength

    if (validResult) {
      this._inflight = null
      // result.buffer stays out of the pool until the consumer releases it,
      // otherwise the next job could overwrite the view it still holds.
      inflight.onDone(
        new Float32Array(buffer, 0, result.count * 3),
        result.count,
        inflight.request,
        result.stats,
        result.calibration,
      )
    } else {
      if (hasBuffer) this._store(buffer)
      this._fail()
    }
  }

  /** Returns a consumed output buffer to the pool. */
  release(buffer: ArrayBuffer): void {
    this._store(buffer)
  }

  private _fail(): void {
    if (this._failed) return

    this._failed = true
    this._inflight = null
    this._onError()
  }

  private _take(byteLength: number): ArrayBuffer {
    let bestIndex = -1
    let bestLength = Number.POSITIVE_INFINITY

    for (let i = 0; i < this._pool.length; i++) {
      const buffer = this._pool[i]!

      if (buffer.byteLength >= byteLength && buffer.byteLength < bestLength) {
        bestIndex = i
        bestLength = buffer.byteLength
      }
    }

    if (bestIndex >= 0) {
      const buffer = this._pool.splice(bestIndex, 1)[0]!

      this._poolBytes -= buffer.byteLength

      return buffer
    }

    return new ArrayBuffer(byteLength)
  }

  private _store(buffer: ArrayBuffer): void {
    if (buffer.byteLength === 0 || buffer.byteLength > this._maxPoolBytes) {
      return
    }

    this._pool.push(buffer)
    this._poolBytes += buffer.byteLength

    while (this._poolBytes > this._maxPoolBytes) {
      let largestIndex = 0

      for (let index = 1; index < this._pool.length; index++) {
        if (
          this._pool[index]!.byteLength > this._pool[largestIndex]!.byteLength
        ) {
          largestIndex = index
        }
      }

      const retired = this._pool.splice(largestIndex, 1)[0]!

      this._poolBytes -= retired.byteLength
    }
  }
}

function isValidAggregationStats(stats: AggregationStats | undefined): boolean {
  return (
    stats !== undefined &&
    ["raw", "centroid", "grid", "blend"].includes(stats.effectiveStrategy) &&
    ["raw", "centroid", "dense", "sparse"].includes(stats.path) &&
    Number.isSafeInteger(stats.inputCount) &&
    stats.inputCount >= 0 &&
    Number.isSafeInteger(stats.activeCount) &&
    stats.activeCount >= 0 &&
    Number.isSafeInteger(stats.gridNodeCount) &&
    stats.gridNodeCount >= 0 &&
    Number.isFinite(stats.compressionRatio) &&
    Number.isFinite(stats.rawMix) &&
    Number.isFinite(stats.gridMix)
  )
}

function isValidAutoMaxCalibration(
  calibration: AutoMaxCalibrationResult | null | undefined,
): boolean {
  if (calibration === null) return true
  if (
    calibration === undefined ||
    !["rgba32float", "rgba16float", "rgba8unorm"].includes(
      calibration.format,
    ) ||
    !Number.isFinite(calibration.resolutionScale) ||
    calibration.resolutionScale <= 0 ||
    !Number.isFinite(calibration.width) ||
    calibration.width <= 0 ||
    !Number.isFinite(calibration.height) ||
    calibration.height <= 0 ||
    !Number.isFinite(calibration.floor) ||
    calibration.floor < 0 ||
    !Number.isFinite(calibration.ceiling) ||
    calibration.ceiling < calibration.floor ||
    !Number.isFinite(calibration.minWeight) ||
    calibration.minWeight < 0 ||
    calibration.minWeight > calibration.floor ||
    calibration.radii.length !== calibration.samples.length ||
    calibration.radii.length > 8
  ) {
    return false
  }

  return calibration.samples.every(
    (sample, index) =>
      Number.isFinite(calibration.radii[index]) &&
      calibration.radii[index]! > 0 &&
      Number.isFinite(sample.radius) &&
      sample.radius === calibration.radii[index] &&
      Number.isFinite(sample.value) &&
      sample.value >= 0,
  )
}
