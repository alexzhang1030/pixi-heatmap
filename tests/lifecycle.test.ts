import { DOMAdapter } from "pixi.js"
import { describe, expect, it, vi } from "vitest"

import { HeatmapLayer } from "../src/HeatmapLayer"

DOMAdapter.set({
  ...DOMAdapter.get(),
  createCanvas: () => ({ getContext: () => null }),
} as never)

const stubRenderer = {
  gl: {},
  render: () => {},
} as never

function createRecordingRenderer() {
  const renders: Array<{
    container: { getChildByLabel(label: string): unknown }
    clear?: boolean
  }> = []
  const renderer = {
    gl: {},
    render: (options: {
      container: { getChildByLabel(label: string): unknown }
      clear?: boolean
    }) => {
      renders.push(options)
    },
  } as never

  return { renderer, renders }
}

function activeSplatInstances(render: {
  container: { getChildByLabel(label: string): unknown }
}): number {
  const splats = render.container.getChildByLabel("heatmap-splat-root") as {
    children: Array<{
      renderable: boolean
      geometry: { instanceCount: number }
    }>
  }

  return splats.children.reduce(
    (count, child) =>
      count + (child.renderable ? child.geometry.instanceCount : 0),
    0,
  )
}

function masterWeights(layer: HeatmapLayer): number[] {
  const intensity = Reflect.get(layer, "_intensity") as object
  const chunks = Reflect.get(intensity, "_chunks") as Array<{
    data: Float32Array
    mesh: { geometry: { instanceCount: number } }
  }>
  const weights: number[] = []

  for (const chunk of chunks) {
    for (let i = 0; i < chunk.mesh.geometry.instanceCount; i++) {
      weights.push(chunk.data[i * 3 + 2]!)
    }
  }

  return weights
}

interface ShaderProgramRef {
  glProgram: { vertex: string | null } | null
  gpuProgram: { vertex: { source: string } | null } | null
}

function readShader(owner: object): ShaderProgramRef {
  return Reflect.get(owner, "_shader") as ShaderProgramRef
}

function readPrograms(layer: HeatmapLayer) {
  const intensity = Reflect.get(layer, "_intensity") as object
  const decay = Reflect.get(layer, "_decayPass") as object | null

  return {
    intensity: readShader(intensity),
    decay: decay ? readShader(decay) : null,
  }
}

describe("HeatmapLayer lifecycle", () => {
  it("draws the direct colorize mesh only after data reaches a target", () => {
    const layer = new HeatmapLayer({ width: 100, height: 80 })
    const display = layer.getChildByLabel("heatmap-colorize") as {
      filters?: unknown[] | null
      renderable: boolean
    } | null

    expect(display).toBeTruthy()
    expect(display?.filters ?? []).toHaveLength(0)
    expect(display?.renderable).toBe(false)

    layer.setRaw(new Float32Array([20, 20, 1]))
    layer.update(stubRenderer)
    expect(display?.renderable).toBe(true)

    layer.clear()
    expect(display?.renderable).toBe(false)
    layer.destroy()
  })

  it("clears visible splats when clear() empties the layer", () => {
    const { renderer, renders } = createRecordingRenderer()
    const layer = new HeatmapLayer({
      width: 100,
      height: 100,
      aggregation: false,
    })

    layer.setPoints([{ x: 10, y: 10, value: 1 }])
    layer.update(renderer)
    expect(activeSplatInstances(renders.at(-1)!)).toBe(1)

    layer.clear()
    layer.update(renderer)

    expect(renders).toHaveLength(2)
    expect(activeSplatInstances(renders.at(-1)!)).toBe(0)
    layer.destroy()
  })

  it("clears visible splats when setPoints receives an empty array", () => {
    const { renderer, renders } = createRecordingRenderer()
    const layer = new HeatmapLayer({
      width: 100,
      height: 100,
      aggregation: false,
    })

    layer.setPoints([{ x: 10, y: 10, value: 1 }])
    layer.update(renderer)

    layer.setPoints([])
    layer.update(renderer)

    expect(renders).toHaveLength(2)
    expect(activeSplatInstances(renders.at(-1)!)).toBe(0)
    layer.destroy()
  })

  it("replaces the visible field when setPoints receives a new dataset", () => {
    const { renderer, renders } = createRecordingRenderer()
    const layer = new HeatmapLayer({
      width: 100,
      height: 100,
      aggregation: false,
    })

    layer.setPoints([
      { x: 10, y: 10, value: 1 },
      { x: 20, y: 20, value: 1 },
    ])
    layer.update(renderer)
    layer.setPoints([{ x: 30, y: 30, value: 1 }])
    layer.update(renderer)

    expect(renders).toHaveLength(2)
    expect(renders.at(-1)?.clear).toBe(true)
    expect(activeSplatInstances(renders.at(-1)!)).toBe(1)
    layer.destroy()
  })

  it("renders repeated trusted replacements from one streaming buffer", () => {
    const { renderer, renders } = createRecordingRenderer()
    const layer = new HeatmapLayer({
      width: 100,
      height: 100,
      aggregation: false,
      maxIntensity: 10,
      resolution: 1,
    })
    const points = new Float32Array([10, 10, 1])
    const statistics = {
      count: 1,
      totalWeight: 1,
      minWeight: 1,
      maxWeight: 1,
      geometricMeanWeight: 1,
    }

    layer.setRawTrusted(points, statistics)
    layer.update(renderer)

    points[0] = 30
    points[1] = 40
    layer.setRawTrusted(points, statistics)
    layer.update(renderer)

    expect(renders).toHaveLength(2)
    expect(renders.at(-1)?.clear).toBe(true)
    expect(activeSplatInstances(renders.at(-1)!)).toBe(1)

    const store = Reflect.get(layer, "_store") as {
      data: Float32Array
    }

    expect(store.data).toBe(points)
    expect(Array.from(store.data.subarray(0, 3))).toEqual([30, 40, 1])
    layer.destroy()
  })

  it("defers direct append master uploads until a full rebuild", () => {
    const layer = new HeatmapLayer({
      width: 100,
      height: 100,
      aggregation: false,
      maxIntensity: 10,
      resolution: 1,
    })

    layer.setRaw(new Float32Array([10, 10, 1, 20, 20, 1]))
    layer.update(stubRenderer)

    const intensity = Reflect.get(layer, "_intensity") as {
      write: (
        source: Float32Array,
        count: number,
        dirtyMin: number,
        dirtyMax: number,
      ) => void
    }
    const write = vi.spyOn(intensity, "write")

    layer.addPoint({ x: 30, y: 30, value: 1 })
    layer.update(stubRenderer)

    expect(write).toHaveBeenCalledTimes(0)

    layer.setRadius(40)
    layer.update(stubRenderer)

    expect(write).toHaveBeenCalledTimes(1)
    expect(write.mock.calls[0]?.slice(1)).toEqual([3, 0, 2])
    expect(masterWeights(layer)).toEqual([1, 1, 1])

    layer.destroy()
  })

  it("reuses synchronous aggregation result buffers", () => {
    const layer = new HeatmapLayer({
      width: 100,
      height: 100,
      aggregation: true,
      aggregationCellSize: 10,
      worker: false,
    })
    const first = [
      { x: 10, y: 10, value: 1 },
      { x: 20, y: 20, value: 1 },
    ]

    layer.setPoints(first)
    layer.update(stubRenderer)

    const pool = Reflect.get(layer, "_syncResultPool") as Float32Array[]

    expect(pool).toHaveLength(1)
    const reused = pool[0]

    layer.setPoints([
      { x: 30, y: 30, value: 1 },
      { x: 40, y: 40, value: 1 },
    ])
    layer.update(stubRenderer)

    expect(pool).toHaveLength(1)
    expect(pool[0]).toBe(reused)
    layer.destroy()
  })

  it("accepts interleaved typed points without object projection", () => {
    const layer = new HeatmapLayer({
      width: 100,
      height: 100,
      aggregation: false,
    })

    layer.setRaw(new Float32Array([10, 20, 2, 30, 40, 3]), 2)
    layer.update(stubRenderer)

    expect(masterWeights(layer)).toEqual([2, 3])
    layer.destroy()
  })

  it("appends typed batches through the public addPoints path", () => {
    const layer = new HeatmapLayer({
      width: 100,
      height: 100,
      aggregation: false,
      resolution: 1,
    })

    layer.addPoints(new Float32Array([10, 20, 2, 30, 40, 3]))
    layer.update(stubRenderer)
    layer.addPoints(new Float32Array([50, 60, 4]))
    layer.update(stubRenderer)
    layer.setRadius(30)
    layer.update(stubRenderer)

    expect(layer.pointCount).toBe(3)
    expect(layer.renderPointCount).toBe(3)
    expect(masterWeights(layer)).toEqual([2, 3, 4])
    layer.destroy()
  })

  it("retains a bounded aggregate field across addPoints batches", () => {
    const layer = new HeatmapLayer({
      width: 100,
      height: 100,
      radius: 10,
      aggregationCellSize: 5,
      pointStorage: "aggregate",
      maxIntensity: 100,
      resolution: 1,
    })
    const batch = new Float32Array([20, 20, 1, 40, 40, 2])

    layer.addPoints(batch)
    layer.update(stubRenderer)
    const retainedAfterFirstBatch = layer.renderPointCount

    layer.addPoints(batch)
    layer.update(stubRenderer)

    expect(layer.pointCount).toBe(4)
    expect(layer.totalWeight).toBe(6)
    expect(layer.renderPointCount).toBe(retainedAfterFirstBatch)
    expect(layer.aggregateStorageBytes).toBeGreaterThan(0)

    layer.setRadius(12)
    layer.update(stubRenderer)

    expect(
      masterWeights(layer).reduce((total, weight) => total + weight, 0),
    ).toBeCloseTo(6)

    layer.clear()
    layer.addPoints(batch)
    layer.update(stubRenderer)

    expect(layer.pointCount).toBe(2)
    expect(layer.totalWeight).toBe(3)
    expect(() => layer.resize(120, 100)).toThrow(/fixed dimensions/)
    layer.destroy()
  })

  it("releases excess CPU and GPU capacity after a large replacement", () => {
    const layer = new HeatmapLayer({
      width: 100,
      height: 100,
      aggregation: false,
    })

    const large = new Float32Array(150_000 * 3)

    for (let offset = 2; offset < large.length; offset += 3) {
      large[offset] = 1
    }
    layer.setRaw(large, 150_000)
    layer.update(stubRenderer)
    const intensity = Reflect.get(layer, "_intensity") as object
    const chunks = Reflect.get(intensity, "_chunks") as unknown[]

    expect(chunks).toHaveLength(1)

    const small = new Float32Array(1_000 * 3)

    for (let offset = 2; offset < small.length; offset += 3) {
      small[offset] = 1
    }
    layer.setRaw(small, 1_000)
    layer.update(stubRenderer)

    const store = Reflect.get(layer, "_store") as { capacity: number }

    expect(chunks.length).toBeLessThanOrEqual(6)
    expect(store.capacity).toBeLessThanOrEqual(4_096)
    layer.destroy()
  })

  it("rebuilds a decayed field at its current effective weight", () => {
    const layer = new HeatmapLayer({
      width: 100,
      height: 100,
      aggregation: false,
      decay: 0.5,
      resolution: 1,
    })

    layer.setPoints([{ x: 10, y: 10, value: 1 }])
    layer.update(stubRenderer)
    layer.update(stubRenderer)
    layer.update(stubRenderer)
    layer.setRadius(20)
    layer.update(stubRenderer)

    expect(masterWeights(layer)).toEqual([0.25])
    layer.destroy()
  })

  it("compacts streaming decay history to a steady-state window", () => {
    const layer = new HeatmapLayer({
      width: 100,
      height: 100,
      aggregation: false,
      decay: 0.5,
      resolution: 1,
    })

    for (let frame = 0; frame <= 180; frame++) {
      layer.addPoint({ x: frame % 100, y: frame % 100, value: 1 })
      layer.update(stubRenderer)
    }

    const store = Reflect.get(layer, "_store") as { count: number }

    expect(store.count).toBeLessThanOrEqual(6)
    layer.destroy()
  })

  it("keeps the colorize mesh live when resizing its render target", () => {
    const layer = new HeatmapLayer({ width: 100, height: 100 })

    layer.update(stubRenderer)

    expect(() => layer.resize(120, 80)).not.toThrow()
    expect(() => layer.update(stubRenderer)).not.toThrow()

    const display = layer.getChildByLabel("heatmap-colorize") as unknown as {
      geometry: { positions: Float32Array }
    }

    expect(Array.from(display.geometry.positions)).toEqual([
      0, 0, 120, 0, 120, 80, 0, 80,
    ])
    layer.destroy()
  })

  it("recreates the decay pass after resizing ping-pong targets", () => {
    const layer = new HeatmapLayer({
      width: 100,
      height: 100,
      decay: 0.05,
    })

    layer.update(stubRenderer)
    layer.update(stubRenderer)

    expect(() => layer.resize(120, 80)).not.toThrow()
    expect(() => layer.update(stubRenderer)).not.toThrow()

    layer.destroy()
  })

  it("keeps cached shader programs live when another layer is destroyed", () => {
    const retired = new HeatmapLayer({ width: 100, height: 100, decay: 0.05 })
    const survivor = new HeatmapLayer({ width: 100, height: 100, decay: 0.05 })

    retired.update(stubRenderer)
    retired.update(stubRenderer)
    survivor.update(stubRenderer)
    survivor.update(stubRenderer)

    const retiredPrograms = readPrograms(retired)
    const survivorPrograms = readPrograms(survivor)

    expect(retiredPrograms.intensity.glProgram).toBe(
      survivorPrograms.intensity.glProgram,
    )
    expect(retiredPrograms.intensity.gpuProgram).toBe(
      survivorPrograms.intensity.gpuProgram,
    )
    expect(retiredPrograms.decay?.glProgram).toBe(
      survivorPrograms.decay?.glProgram,
    )
    expect(retiredPrograms.decay?.gpuProgram).toBe(
      survivorPrograms.decay?.gpuProgram,
    )

    retired.destroy()

    expect(survivorPrograms.intensity.glProgram?.vertex).toEqual(
      expect.any(String),
    )
    expect(survivorPrograms.intensity.gpuProgram?.vertex?.source).toEqual(
      expect.any(String),
    )
    expect(survivorPrograms.decay?.glProgram?.vertex).toEqual(
      expect.any(String),
    )
    expect(survivorPrograms.decay?.gpuProgram?.vertex?.source).toEqual(
      expect.any(String),
    )

    survivor.destroy()
  })
})
