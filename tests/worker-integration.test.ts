import { DOMAdapter } from "pixi.js"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { HeatmapLayer } from "../src/HeatmapLayer"
import {
  aggregatePoints,
  aggregatePointsContinuous,
  createAggregationScratch,
  estimateRenderedMaxIntensity,
} from "../src/data/aggregate"

import type { AggregationStats } from "../src/data/aggregate"
import type { AggregateJob, AggregateResult } from "../src/data/worker/protocol"

DOMAdapter.set({
  ...DOMAdapter.get(),
  createCanvas: () => ({ getContext: () => null }),
} as never)

type MessageListener = (event: MessageEvent<AggregateResult>) => void
type ErrorListener = () => void

class FakeWorker {
  static instances: FakeWorker[] = []

  jobs: AggregateJob[] = []
  private _messageListener: MessageListener | null = null
  private _errorListener: ErrorListener | null = null

  constructor() {
    FakeWorker.instances.push(this)
  }

  postMessage(job: AggregateJob): void {
    this.jobs.push(job)
  }

  addEventListener(
    type: "message" | "error",
    listener: MessageListener | ErrorListener,
  ): void {
    if (type === "message") {
      this._messageListener = (listener as MessageListener)
    } else {
      this._errorListener = (listener as ErrorListener)
    }
  }

  answerNext(): void {
    const job = this.jobs.shift()

    if (!job) throw new Error("no worker job to answer")

    const points = new Float32Array(job.buffer, 0, job.count * 3)
    const outputCount = job.count * (job.strategy === "continuous" ? 2 : 1)
    const out = new Float32Array(job.buffer, 0, outputCount * 3)
    let count = job.count
    const stats: AggregationStats = {
      effectiveStrategy: job.strategy === "raw" ? "raw" : "centroid",
      path: job.strategy === "raw" ? "raw" : "centroid",
      inputCount: job.count,
      activeCount: job.count,
      gridNodeCount: 0,
      compressionRatio: job.strategy === "raw" ? 1 : 0,
      rawMix: job.strategy === "raw" ? 1 : 0,
      gridMix: job.strategy === "raw" ? 0 : 1,
    }

    if (job.strategy === "raw") {
      out.set(points.subarray(0, job.count * 3))
    } else {
      const aggregate =
        job.strategy === "continuous"
          ? aggregatePointsContinuous
          : aggregatePoints

      count =
        job.strategy === "continuous"
          ? aggregate(
              points,
              job.count,
              job.cellSize,
              out,
              createAggregationScratch(),
              { width: job.width, height: job.height },
              stats,
              job.minimumRawMix,
            )
          : aggregate(
              points,
              job.count,
              job.cellSize,
              out,
              createAggregationScratch(),
              { width: job.width, height: job.height },
            )
      if (job.strategy === "centroid") {
        stats.compressionRatio = count / job.count
      }
    }
    const calibrationRequest = job.calibration
    let floor = 0
    let ceiling = 0
    let minWeight = Number.POSITIVE_INFINITY

    for (let offset = 2; offset < count * 3; offset += 3) {
      const weight = out[offset]!

      floor = Math.max(floor, weight)
      ceiling += weight
      if (weight > 0) minWeight = Math.min(minWeight, weight)
    }
    const calibration = calibrationRequest
      ? {
          ...calibrationRequest,
          floor,
          ceiling,
          minWeight: Number.isFinite(minWeight) ? minWeight : 0,
          samples: calibrationRequest.radii.map((radius) => ({
            radius,
            value: estimateRenderedMaxIntensity(
              out,
              count,
              radius,
              createAggregationScratch(),
              { width: job.width, height: job.height },
              calibrationRequest.format,
              calibrationRequest.resolutionScale,
            ),
          })),
        }
      : null

    this._messageListener?.({
      data: {
        type: "result",
        id: job.id,
        buffer: job.buffer,
        count,
        stats,
        calibration,
      },
    } as MessageEvent<AggregateResult>)
  }

  terminate(): void {}

  fail(): void {
    this._errorListener?.()
  }
}

interface RenderRecord {
  clear: boolean
  fullInstances: number
  stagedInstances: number
  target: unknown
}

function instanceCount(
  root: {
    children: Array<{
      renderable: boolean
      geometry: { instanceCount: number }
    }>
  } | null,
): number {
  if (!root) return 0

  return root.children.reduce(
    (total, child) =>
      total + (child.renderable ? child.geometry.instanceCount : 0),
    0,
  )
}

function createGridPoints(count: number): Float32Array {
  const points = new Float32Array(count * 3)

  for (let index = 0; index < count; index++) {
    const offset = index * 3

    points[offset] = index % 100
    points[offset + 1] = Math.floor(index / 100) % 100
    points[offset + 2] = 1
  }

  return points
}

function createSparsePoints(count: number): Float32Array {
  const points = new Float32Array(count * 3)

  for (let index = 0; index < count; index++) {
    const offset = index * 3

    points[offset] = index * 1_000
    points[offset + 1] = index % 2
    points[offset + 2] = 1
  }

  return points
}

function createRecordingRenderer(): {
  renderer: never
  renders: RenderRecord[]
} {
  const renders: RenderRecord[] = []
  const renderer = {
    gl: {},
    context: { extensions: { colorBufferFloat: {} } },
    render: (options: {
      clear?: boolean
      target?: unknown
      container: {
        getChildByLabel(label: string): {
          children: Array<{
            renderable: boolean
            geometry: { instanceCount: number }
          }>
        } | null
      }
    }) => {
      renders.push({
        clear: options.clear ?? false,
        fullInstances: instanceCount(
          options.container.getChildByLabel("heatmap-splat-root"),
        ),
        stagedInstances: instanceCount(
          options.container.getChildByLabel("heatmap-splat-staging"),
        ),
        target: options.target,
      })
    },
  }

  return { renderer: renderer as never, renders }
}

const originalWorker = globalThis.Worker

beforeEach(() => {
  FakeWorker.instances.length = 0
  globalThis.Worker = (FakeWorker as unknown as typeof Worker)
})

afterEach(() => {
  vi.restoreAllMocks()
  if (originalWorker === undefined) {
    Reflect.deleteProperty(globalThis, "Worker")
  } else {
    globalThis.Worker = originalWorker
  }
})

describe("HeatmapLayer worker aggregation coverage", () => {
  it("renders a point appended while the initial full job is in flight", () => {
    const { renderer, renders } = createRecordingRenderer()
    const layer = new HeatmapLayer({
      width: 100,
      height: 100,
      aggregation: true,
      aggregationCellSize: 10,
      worker: true,
      resolution: 1,
      maxIntensity: 10,
    })

    layer.setRaw(new Float32Array([10, 10, 1, 20, 20, 1]))
    layer.update(renderer)

    const worker = FakeWorker.instances[0]!

    expect(worker.jobs).toHaveLength(1)

    layer.addPoint({ x: 30, y: 30, value: 1 })
    layer.update(renderer)
    worker.answerNext()
    layer.update(renderer)

    expect(worker.jobs).toHaveLength(1)
    expect(worker.jobs[0]?.count).toBe(1)

    worker.answerNext()
    layer.update(renderer)

    expect(
      renders.some((render) => !render.clear && render.stagedInstances === 1),
    ).toBe(true)

    layer.destroy()
  })

  it("keeps a newer full job pending while an earlier result applies", () => {
    const { renderer, renders } = createRecordingRenderer()
    const layer = new HeatmapLayer({
      width: 100,
      height: 100,
      aggregation: true,
      aggregationCellSize: 10,
      worker: true,
      resolution: 1,
      maxIntensity: 10,
    })

    layer.setRaw(new Float32Array([10, 10, 1, 20, 20, 1]))
    layer.update(renderer)

    const worker = FakeWorker.instances[0]!

    worker.answerNext()
    layer.addPoint({ x: 30, y: 30, value: 1 })
    layer.update(renderer)

    expect(worker.jobs).toHaveLength(1)
    expect(worker.jobs[0]?.count).toBe(3)
    expect(renders).toHaveLength(0)

    worker.answerNext()
    layer.update(renderer)

    expect(renders).toHaveLength(1)
    expect(renders[0]?.clear).toBe(true)
    expect(renders[0]?.fullInstances).toBe(3)

    layer.destroy()
  })

  it("replaces queued work with a full job from the current dataset", () => {
    const { renderer } = createRecordingRenderer()
    const layer = new HeatmapLayer({
      width: 100,
      height: 100,
      aggregation: true,
      aggregationCellSize: 10,
      worker: true,
      resolution: 1,
      maxIntensity: 10,
    })

    layer.setRaw(new Float32Array([10, 10, 1, 20, 20, 1]))
    layer.update(renderer)

    const worker = FakeWorker.instances[0]!

    worker.answerNext()
    layer.update(renderer)

    layer.addPoint({ x: 30, y: 30, value: 1 })
    layer.update(renderer)
    layer.addPoint({ x: 40, y: 40, value: 1 })
    layer.update(renderer)

    layer.setRaw(new Float32Array([75, 75, 4]))
    worker.answerNext()

    expect(worker.jobs).toHaveLength(0)

    layer.update(renderer)
    expect(worker.jobs).toHaveLength(1)
    expect(worker.jobs[0]?.count).toBe(1)

    layer.destroy()
  })

  it("replaces an in-flight zoom job with the current cell size", () => {
    const { renderer } = createRecordingRenderer()
    const layer = new HeatmapLayer({
      width: 100,
      height: 100,
      radius: 20,
      aggregation: true,
      worker: true,
      resolution: 1,
      maxIntensity: 10,
    })
    const points = createGridPoints(16_385)

    layer.setRaw(points)
    layer.update(renderer)

    const worker = FakeWorker.instances[0]!
    const staleCellSize = worker.jobs[0]?.cellSize

    layer.setZoom(2)
    layer.update(renderer)
    worker.answerNext()
    layer.update(renderer)

    expect(worker.jobs).toHaveLength(1)
    expect(worker.jobs[0]?.cellSize).toBe(2.5)
    expect(worker.jobs[0]?.cellSize).not.toBe(staleCellSize)

    layer.destroy()
  })

  it("bypasses worker aggregation while the radius-following source is raw", () => {
    const { renderer, renders } = createRecordingRenderer()
    const layer = new HeatmapLayer({
      width: 100,
      height: 100,
      aggregation: true,
      worker: true,
      resolution: 1,
      maxIntensity: 10,
    })
    const points = createGridPoints(12_000)

    layer.setRaw(points)
    layer.update(renderer)

    expect(FakeWorker.instances).toHaveLength(0)
    expect(renders.at(-1)?.clear).toBe(true)
    expect(renders.at(-1)?.fullInstances).toBe(12_000)

    layer.destroy()
  })

  it("enters continuous aggregation through a raw-equivalent count blend", () => {
    const { renderer } = createRecordingRenderer()
    const layer = new HeatmapLayer({
      width: 100,
      height: 100,
      aggregation: true,
      worker: true,
      resolution: 1,
      maxIntensity: 10,
    })

    layer.setRaw(createGridPoints(12_001))
    layer.update(renderer)

    const worker = FakeWorker.instances[0]!

    expect(worker.jobs).toHaveLength(1)
    expect(worker.jobs[0]?.strategy).toBe("continuous")
    expect(worker.jobs[0]?.minimumRawMix).toBeGreaterThan(0.99)

    layer.destroy()
  })

  it("reuses an effective raw continuous snapshot across zoom changes", () => {
    const { renderer } = createRecordingRenderer()
    const layer = new HeatmapLayer({
      width: 100,
      height: 100,
      radius: 20,
      aggregation: true,
      worker: true,
      resolution: 1,
      maxIntensity: 10,
    })

    layer.setRaw(createSparsePoints(20_001))
    layer.update(renderer)

    const worker = FakeWorker.instances[0]!

    worker.answerNext()
    layer.update(renderer)

    expect(Reflect.get(layer, "_continuousResultIsRaw")).toBe(true)

    layer.setZoom(2)
    layer.update(renderer)

    expect(worker.jobs).toHaveLength(0)

    layer.destroy()
  })

  it("renders a same-source zoom result as an intermediate and converges", () => {
    let now = 0

    vi.spyOn(performance, "now").mockImplementation(() => now)

    const { renderer, renders } = createRecordingRenderer()
    const layer = new HeatmapLayer({
      width: 100,
      height: 100,
      radius: 20,
      aggregation: true,
      worker: true,
      resolution: 1,
      maxIntensity: 10,
    })
    const points = createGridPoints(16_385)

    layer.setRaw(points)
    layer.update(renderer)

    const worker = FakeWorker.instances[0]!

    worker.answerNext()
    layer.update(renderer)
    layer.setZoom(1.5)
    layer.update(renderer)
    worker.answerNext()

    layer.setZoom(2)
    now = 16

    const renderCount = renders.length

    layer.update(renderer)

    expect(renders).toHaveLength(renderCount + 1)
    expect(renders.at(-1)?.clear).toBe(true)
    expect(renders.at(-1)?.fullInstances).toBeGreaterThan(0)
    expect(worker.jobs).toHaveLength(1)
    expect(worker.jobs[0]?.cellSize).toBe(2.5)
    expect(Reflect.get(layer, "_aggregationNeedsResubmit")).toBe(false)

    worker.answerNext()
    now = 32
    layer.update(renderer)

    expect(renders).toHaveLength(renderCount + 2)
    expect(renders.at(-1)?.clear).toBe(true)
    expect(worker.jobs).toHaveLength(0)
    expect(Reflect.get(layer, "_aggregationZoomPending")).toBe(false)
    expect(Reflect.get(layer, "_aggregationNeedsResubmit")).toBe(false)

    layer.destroy()
  })

  it("keeps initial-job zoom calibration transient until the final snapshot", () => {
    const { renderer } = createRecordingRenderer()
    const layer = new HeatmapLayer({
      width: 100,
      height: 100,
      radius: 20,
      aggregation: true,
      worker: true,
      resolution: 1,
      maxIntensity: "auto",
    })

    layer.setRaw(createGridPoints(16_400))
    layer.update(renderer)

    const worker = FakeWorker.instances[0]!

    expect(worker.jobs[0]?.calibration?.radii).toHaveLength(5)

    layer.setZoom(2)
    layer.update(renderer)
    worker.answerNext()
    layer.update(renderer)

    expect(worker.jobs[0]?.calibration?.radii).toHaveLength(1)

    const state = layer as unknown as {
      _autoMaxSnapshotKey: string
      _renderSnapshotFinal: boolean
      _autoMaxSamples: Array<{ snapshotKey: string }>
      _autoMaxTransitionEndAt: number
    }
    const intermediateKey = state._autoMaxSnapshotKey

    expect(state._renderSnapshotFinal).toBe(false)
    expect(
      state._autoMaxSamples.some(
        (sample) => sample.snapshotKey === intermediateKey,
      ),
    ).toBe(false)

    worker.answerNext()
    layer.update(renderer)

    expect(state._renderSnapshotFinal).toBe(true)
    expect(state._autoMaxSnapshotKey).not.toBe(intermediateKey)
    expect(
      state._autoMaxSamples.some(
        (sample) => sample.snapshotKey === state._autoMaxSnapshotKey,
      ),
    ).toBe(true)
    expect(state._autoMaxTransitionEndAt).toBeGreaterThan(0)

    layer.destroy()
  })

  it("installs full worker calibration at the frame boundary", () => {
    const { renderer } = createRecordingRenderer()
    const layer = new HeatmapLayer({
      width: 100,
      height: 100,
      radius: 20,
      aggregation: true,
      aggregationCellSize: 10,
      worker: true,
      resolution: 1,
      maxIntensity: "auto",
    })
    const estimator = vi.spyOn(
      layer as unknown as {
        _estimateMaxIntensity(
          data: Float32Array,
          count: number,
          radius: number,
        ): number
      },
      "_estimateMaxIntensity",
    )

    layer.setRaw(new Float32Array([10, 10, 1, 14, 10, 1, 20, 10, 1]))
    layer.update(renderer)

    const worker = FakeWorker.instances[0]!

    worker.answerNext()
    layer.update(renderer)

    const state = layer as unknown as {
      _autoMaxSnapshotKey: string
      _autoMaxTrajectoryKey: string
      _autoMaxSamples: Array<{ snapshotKey: string }>
      _clearAutoMaxSamples(): void
    }

    expect(estimator).not.toHaveBeenCalled()
    expect(
      state._autoMaxSamples.filter(
        (sample) => sample.snapshotKey === state._autoMaxSnapshotKey,
      ),
    ).toHaveLength(5)
    expect(
      state._autoMaxSamples.filter(
        (sample) => sample.snapshotKey === state._autoMaxTrajectoryKey,
      ),
    ).toHaveLength(5)

    const trajectoryKey = state._autoMaxTrajectoryKey

    state._clearAutoMaxSamples()
    expect(state._autoMaxTrajectoryKey).toBe(trajectoryKey)

    layer.destroy()
  })

  it("drops an append result captured at an earlier zoom cell size", () => {
    let now = 0

    vi.spyOn(performance, "now").mockImplementation(() => now)

    const { renderer, renders } = createRecordingRenderer()
    const layer = new HeatmapLayer({
      width: 100,
      height: 100,
      radius: 20,
      aggregation: true,
      worker: true,
      resolution: 1,
      maxIntensity: 10,
    })
    const points = createGridPoints(16_385)

    layer.setRaw(points)
    layer.update(renderer)

    const worker = FakeWorker.instances[0]!

    worker.answerNext()
    layer.update(renderer)

    layer.addPoint({ x: 50, y: 50, value: 1 })
    layer.update(renderer)

    expect(worker.jobs).toHaveLength(1)

    layer.setZoom(2)
    now = 16
    layer.update(renderer)
    worker.answerNext()

    const renderCount = renders.length

    layer.update(renderer)

    expect(
      renders.slice(renderCount).some((render) => render.stagedInstances > 0),
    ).toBe(false)
    expect(worker.jobs).toHaveLength(1)
    expect(worker.jobs[0]?.cellSize).toBe(2.5)

    layer.destroy()
  })

  it("rebases incremental centroid batches after the input settles", () => {
    let now = 0

    vi.spyOn(performance, "now").mockImplementation(() => now)

    const { renderer, renders } = createRecordingRenderer()
    const layer = new HeatmapLayer({
      width: 100,
      height: 100,
      aggregation: true,
      aggregationCellSize: 10,
      worker: true,
      resolution: 1,
      maxIntensity: 10,
    })

    layer.setRaw(new Float32Array([1, 1, 1, 9, 9, 1]))
    layer.update(renderer)

    const worker = FakeWorker.instances[0]!

    worker.answerNext()
    layer.update(renderer)

    layer.addPoint({ x: 5, y: 5, value: 1 })
    layer.update(renderer)
    worker.answerNext()
    layer.update(renderer)

    expect(
      renders.some((render) => !render.clear && render.stagedInstances === 1),
    ).toBe(true)
    expect(worker.jobs).toHaveLength(0)

    now = 100
    layer.update(renderer)

    expect(worker.jobs).toHaveLength(0)

    now = 600
    layer.update(renderer)

    expect(worker.jobs).toHaveLength(1)
    expect(worker.jobs[0]?.count).toBe(3)

    worker.answerNext()
    layer.update(renderer)

    expect(
      renders.some((render) => render.clear && render.fullInstances === 1),
    ).toBe(true)

    layer.destroy()
  })

  it("bounds continuous append work by rebasing after 32 batches", () => {
    let now = 0

    vi.spyOn(performance, "now").mockImplementation(() => now)

    const { renderer } = createRecordingRenderer()
    const layer = new HeatmapLayer({
      width: 100,
      height: 100,
      aggregation: true,
      aggregationCellSize: 10,
      worker: true,
      resolution: 1,
      maxIntensity: 10,
    })

    layer.setRaw(new Float32Array([1, 1, 1]))
    layer.update(renderer)

    const worker = FakeWorker.instances[0]!

    worker.answerNext()
    layer.update(renderer)

    for (let batch = 1; batch <= 32; batch++) {
      now = batch * 100
      layer.addPoint({ x: batch % 100, y: batch % 100, value: 1 })
      layer.update(renderer)
      worker.answerNext()
      layer.update(renderer)

      expect(worker.jobs).toHaveLength(batch === 32 ? 1 : 0)
    }

    expect(worker.jobs[0]?.count).toBe(33)

    layer.destroy()
  })

  it("reuses fixed-cell aggregation when only the render radius changes", () => {
    const { renderer } = createRecordingRenderer()
    const layer = new HeatmapLayer({
      width: 100,
      height: 100,
      radius: 20,
      aggregation: true,
      aggregationCellSize: 10,
      worker: true,
      resolution: 1,
      maxIntensity: 10,
    })

    layer.setRaw(new Float32Array([1, 1, 1, 9, 9, 1]))
    layer.update(renderer)

    const worker = FakeWorker.instances[0]!

    worker.answerNext()
    layer.update(renderer)

    layer.setRadius(40)
    layer.update(renderer)

    expect(worker.jobs).toHaveLength(0)

    layer.destroy()
  })

  it("switches a resized target on the completed replacement frame", () => {
    const { renderer, renders } = createRecordingRenderer()
    const layer = new HeatmapLayer({
      width: 100,
      height: 100,
      aggregation: true,
      aggregationCellSize: 10,
      worker: true,
      resolution: 1,
      maxIntensity: 10,
    })

    layer.setRaw(new Float32Array([10, 10, 1, 20, 20, 1]))
    layer.update(renderer)

    const worker = FakeWorker.instances[0]!

    worker.answerNext()
    layer.update(renderer)

    const populatedTarget = renders.at(-1)?.target

    layer.setRaw(new Float32Array([75, 75, 4]))
    layer.update(renderer)
    layer.resize(120, 80)
    layer.update(renderer)

    expect(renders.at(-1)?.target).toBe(populatedTarget)
    expect(Reflect.get(layer, "_targetResizePending")).toBe(true)

    worker.answerNext()
    layer.update(renderer)

    expect(renders.at(-1)?.target).not.toBe(populatedTarget)
    expect(renders.at(-1)?.clear).toBe(true)
    expect(renders.at(-1)?.fullInstances).toBe(1)
    expect(Reflect.get(layer, "_targetResizePending")).toBe(false)

    layer.destroy()
  })
})
