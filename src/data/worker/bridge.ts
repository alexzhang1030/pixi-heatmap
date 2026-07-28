import type {
  AggregateJob,
  AggregateResult,
  AggregationStrategy,
} from "./protocol"

/**
 * Self-contained aggregation job input, produced by the job factory at send
 * time (never at submit time): the factory reads the layer's current tail
 * cursor and store, so a queued pending job covers exactly the points that
 * have not been confirmed splatted when it actually runs — no stale live
 * views into a reallocating store buffer, no double-covering tails that
 * earlier in-flight jobs already aggregated.
 */
export interface AggregateJobInput {
  /** Copied (x, y, weight) triples, count entries. */
  data: Float32Array
  count: number
  cellSize: number
  strategy: AggregationStrategy
  width: number
  height: number
  /** store.count covered by this job — the tail cursor it advances to. */
  end: number
  /** Layer epoch at send time; stale-epoch results are dropped downstream. */
  epoch: number
}

export type AggregateJobFactory = () => AggregateJobInput | null

export type AggregateCallback = (
  out: Float32Array,
  count: number,
  end: number,
  epoch: number,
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
  onDone: AggregateCallback
  end: number
  epoch: number
}

interface QueuedJob {
  makeJob: AggregateJobFactory
  onDone: AggregateCallback
}

/**
 * Double-buffered worker client: each job transfers a points buffer and an
 * output buffer out, and the worker transfers both back with the result, so
 * steady-state aggregation reuses its bulk ArrayBuffers. Only the latest job
 * matters — a submit while busy replaces the pending one.
 *
 * Results are always delivered to the callback of the job that produced
 * them (never to the latest submitter's callback), because the callback
 * carries that job's coverage: delivering job A's result to job C's callback
 * would advance the tail cursor past points that were never aggregated.
 */
export class WorkerAggregator {
  private readonly _worker: Worker
  private readonly _onError: () => void
  private readonly _pool: ArrayBuffer[] = []
  private _inflight: InflightJob | null = null
  private _pending: QueuedJob | null = null
  private _failed = false

  constructor(worker: Worker, onError: () => void = () => {}) {
    this._worker = worker
    this._onError = onError
    this._worker.addEventListener(
      "message",
      (event: MessageEvent<AggregateResult>) => this._handleResult(event.data),
    )
    this._worker.addEventListener("error", () => this._fail())
  }

  submit(makeJob: AggregateJobFactory, onDone: AggregateCallback): void {
    if (this._failed) return

    if (this._inflight) {
      // Latest-wins: the replaced pending job never runs. That loses no
      // points — the tail cursor only advances when a result lands, so the
      // next factory run re-covers everything the dropped job would have.
      this._pending = { makeJob, onDone }

      return
    }

    this._run(makeJob, onDone)
  }

  dispose(): void {
    this._worker.terminate()
    this._pool.length = 0
    this._inflight = null
    this._pending = null
  }

  private _run(makeJob: AggregateJobFactory, onDone: AggregateCallback): void {
    const job = makeJob()

    // Nothing new to aggregate right now — stay idle so the next submit
    // sends immediately.
    if (!job || job.count <= 0) return

    const pointsByteLength = job.count * 3 * 4
    const outputByteLength =
      job.count * 3 * 4 * (job.strategy === "continuous" ? 2 : 1)
    const pointsBuffer = this._take(pointsByteLength)
    const outBuffer = this._take(outputByteLength)

    new Float32Array(pointsBuffer).set(job.data.subarray(0, job.count * 3))
    this._inflight = { onDone, end: job.end, epoch: job.epoch }

    const message: AggregateJob = {
      type: "aggregate",
      id: 0,
      points: pointsBuffer,
      out: outBuffer,
      count: job.count,
      cellSize: job.cellSize,
      strategy: job.strategy,
      width: job.width,
      height: job.height,
    }

    try {
      this._worker.postMessage(message, [pointsBuffer, outBuffer])
    } catch {
      this._pool.push(pointsBuffer, outBuffer)
      this._fail()
    }
  }

  private _handleResult(result: AggregateResult): void {
    if (result.type !== "result") return

    this._pool.push(result.points)

    const inflight = this._inflight

    this._inflight = null

    if (inflight) {
      // result.out stays out of the pool until the consumer releases it,
      // otherwise the next job could overwrite the view it still holds.
      inflight.onDone(
        new Float32Array(result.out, 0, result.count * 3),
        result.count,
        inflight.end,
        inflight.epoch,
      )
    }

    if (this._pending) {
      const pending = this._pending

      this._pending = null
      this._run(pending.makeJob, pending.onDone)
    }
  }

  /** Returns a consumed output buffer to the pool. */
  release(buffer: ArrayBuffer): void {
    this._pool.push(buffer)
  }

  private _fail(): void {
    if (this._failed) return

    this._failed = true
    this._inflight = null
    this._pending = null
    this._onError()
  }

  private _take(byteLength: number): ArrayBuffer {
    for (let i = this._pool.length - 1; i >= 0; i--) {
      const buffer = this._pool[i]!

      if (buffer.byteLength >= byteLength) {
        this._pool.splice(i, 1)

        return buffer
      }
    }

    return new ArrayBuffer(byteLength)
  }
}
