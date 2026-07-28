import { Container, DOMAdapter } from "pixi.js"
import { describe, expect, it } from "vitest"

import { HeatmapLayer } from "../src/HeatmapLayer"

// GlProgram.from probes a WebGL test context through the DOM adapter; a
// null-context canvas keeps construction GPU-free in node.
DOMAdapter.set({
  ...DOMAdapter.get(),
  createCanvas: () => ({ getContext: () => null }),
} as never)

// update() only touches the renderer past the zoom-tracking step; a stub
// carries the frame through _render without GPU work.
const stubRenderer = {
  gl: {},
  render: () => {},
} as never
const floatStubRenderer = {
  gl: {},
  context: { extensions: { colorBufferFloat: {} } },
  render: () => {},
} as never

interface TestPoint {
  x: number
  y: number
  value: number
}

// Pixi only writes worldTransform during a real render pass, so the tests
// set it directly for an unparented layer. Parented layers compute the current
// global transform so a parent scale change reaches the same prerender frame.
function setWorldTransform(
  layer: HeatmapLayer,
  scale: number,
  rotation = 0,
): void {
  const t = layer.worldTransform
  const cs = Math.cos(rotation) * scale
  const sn = Math.sin(rotation) * scale

  t.a = cs
  t.b = sn
  t.c = -sn
  t.d = cs
}

describe("HeatmapLayer auto zoom (viewport tracking)", () => {
  it("clamps the effective zoom and its default aggregation cell size", () => {
    const layer = new HeatmapLayer({
      width: 100,
      height: 100,
      radius: 40,
      minZoom: 0.5,
      maxZoom: 2,
    })

    layer.setZoom(0.1)
    expect(layer.zoom).toBe(0.5)
    expect(layer.aggregationCellSize).toBeCloseTo(20, 8)

    layer.setZoom(10)
    expect(layer.zoom).toBe(2)
    expect(layer.aggregationCellSize).toBeCloseTo(5, 8)

    layer.destroy()
  })

  it("clamps viewport auto tracking to the configured zoom range", () => {
    const layer = new HeatmapLayer({
      width: 100,
      height: 100,
      minZoom: 0.5,
      maxZoom: 2,
    })

    setWorldTransform(layer, 0.1)
    layer.update(stubRenderer)
    expect(layer.zoom).toBe(0.5)

    setWorldTransform(layer, 10)
    layer.update(stubRenderer)
    expect(layer.zoom).toBe(2)

    layer.destroy()
  })

  it("applies zoom bounds to the initial effective radius", () => {
    const layer = new HeatmapLayer({
      width: 100,
      height: 100,
      radius: 40,
      minZoom: 2,
    })

    expect(layer.zoom).toBe(2)
    expect(layer.aggregationCellSize).toBeCloseTo(5, 8)

    layer.destroy()
  })

  it("follows the worldTransform scale of its ancestors by default", () => {
    const layer = new HeatmapLayer({ width: 100, height: 100 })

    setWorldTransform(layer, 2)
    layer.update(stubRenderer)

    expect(layer.zoom).toBeCloseTo(2, 5)

    setWorldTransform(layer, 0.5)
    layer.update(stubRenderer)

    expect(layer.zoom).toBeCloseTo(0.5, 5)

    layer.destroy()
  })

  it("observes a parent scale change on the first update", () => {
    const parent = new Container()
    const layer = new HeatmapLayer({ width: 100, height: 100 })

    parent.addChild(layer)
    parent.scale.set(2)
    layer.update(stubRenderer)

    expect(layer.zoom).toBeCloseTo(2, 5)

    layer.destroy()
    parent.destroy()
  })

  it("is rotation-invariant: rotation alone never changes the zoom", () => {
    const layer = new HeatmapLayer({ width: 100, height: 100 })

    setWorldTransform(layer, 2, Math.PI / 3)
    layer.update(stubRenderer)

    expect(layer.zoom).toBeCloseTo(2, 5)

    layer.destroy()
  })

  it("setZoom() pins the zoom and disables tracking", () => {
    const layer = new HeatmapLayer({ width: 100, height: 100 })

    layer.setZoom(5)
    setWorldTransform(layer, 2)
    layer.update(stubRenderer)

    expect(layer.zoom).toBe(5)

    layer.resumeAutoZoom()
    layer.update(stubRenderer)

    expect(layer.zoom).toBeCloseTo(2, 5)

    layer.destroy()
  })

  it("restores refined overlap density after zoom settles and caches it by radius", () => {
    const now = vi.spyOn(performance, "now")

    now.mockReturnValue(1_000)
    const layer = new HeatmapLayer({
      width: 200,
      height: 200,
      maxIntensity: "auto",
      aggregation: false,
    })
    layer.setPoints([
      { x: 90, y: 100, value: 1 },
      { x: 96, y: 100, value: 1 },
    ])

    setWorldTransform(layer, 1)
    layer.update(stubRenderer)
    const maxAtZoom1 = layer.maxIntensity

    now.mockReturnValue(1_010)
    setWorldTransform(layer, 2)
    layer.update(stubRenderer)
    const maxDuringZoom = layer.maxIntensity

    now.mockReturnValue(1_161)
    layer.update(stubRenderer)
    const maxAfterSettle = layer.maxIntensity

    expect(maxAtZoom1).toBeCloseTo(1.94281472, 8)
    expect(maxAfterSettle).toBeCloseTo(1.77623552, 8)
    expect(maxDuringZoom).toBeGreaterThan(maxAfterSettle)
    expect(maxDuringZoom / maxAfterSettle).toBeLessThan(1.1)

    now.mockReturnValue(1_170)
    setWorldTransform(layer, 1)
    layer.update(stubRenderer)

    expect(layer.maxIntensity).toBeCloseTo(maxAtZoom1, 8)

    layer.destroy()
    now.mockRestore()
  })

  it("estimates settled zoom density from the aggregated splat source", () => {
    const now = vi.spyOn(performance, "now")

    now.mockReturnValue(1_000)
    const layer = new HeatmapLayer({
      width: 200,
      height: 200,
      maxIntensity: "auto",
      aggregation: true,
      aggregationCellSize: 10,
      worker: false,
    })
    layer.setPoints([
      { x: 10, y: 10, value: 1 },
      { x: 14, y: 10, value: 1 },
      { x: 20, y: 10, value: 1 },
    ])
    layer.update(stubRenderer)

    expect(layer.maxIntensity).toBeCloseTo(2.8658347752240676, 8)

    now.mockReturnValue(1_010)
    setWorldTransform(layer, 2)
    layer.update(stubRenderer)
    const maxDuringZoom = layer.maxIntensity

    now.mockReturnValue(1_161)
    layer.update(stubRenderer)
    const maxAfterSettle = layer.maxIntensity

    // The first two source points aggregate to one splat at (12, 10) with
    // weight 2. The refined shader-kernel peak at radius 12.5 is therefore
    // 2.494263109; the three raw points produce 2.404682009.
    expect(maxAfterSettle).toBeCloseTo(2.4942631090827994, 8)
    expect(maxDuringZoom).toBeGreaterThan(maxAfterSettle)
    expect(maxDuringZoom / maxAfterSettle).toBeLessThan(1.15)

    layer.destroy()
    now.mockRestore()
  })

  it("keeps auto max invariant across estimator grid boundaries", () => {
    function measure(points: TestPoint[]) {
      const layer = new HeatmapLayer({
        width: 100,
        height: 100,
        radius: 25,
        maxIntensity: "auto",
        aggregation: false,
      })

      layer.setPoints(points)
      layer.update(stubRenderer)
      const max = layer.maxIntensity

      layer.destroy()

      return max
    }

    const sameCell = measure([
      { x: 5.24, y: 5.24, value: 1 },
      { x: 5.26, y: 5.26, value: 1 },
    ])
    const diagonalBoundary = measure([
      { x: 6.24, y: 6.24, value: 1 },
      { x: 6.26, y: 6.26, value: 1 },
    ])

    expect(sameCell).toBeCloseTo(2, 5)
    expect(diagonalBoundary).toBeCloseTo(sameCell, 5)
  })

  it("tracks calibrated density growth immediately on zoom change", () => {
    const layer = new HeatmapLayer({
      width: 200,
      height: 200,
      maxIntensity: "auto",
      aggregation: false,
    })

    const points = []

    for (let x = 0; x < 20; x++) {
      for (let y = 0; y < 20; y++) {
        points.push({ x: 10 + x * 6, y: 10 + y * 6, value: 1 })
      }
    }
    layer.setPoints(points)

    setWorldTransform(layer, 1)
    layer.update(stubRenderer)
    const maxAtZoom1 = (layer as never as { _maxIntensity: number })
      ._maxIntensity

    // The calibrated peak curve updates in the same frame as the viewport.
    setWorldTransform(layer, 2)
    layer.update(stubRenderer)
    const maxAtZoom2 = (layer as never as { _maxIntensity: number })
      ._maxIntensity

    expect(maxAtZoom2 / maxAtZoom1).toBeGreaterThan(0.25)
    expect(maxAtZoom2 / maxAtZoom1).toBeLessThan(0.3)

    layer.destroy()
  })

  it("returns to the same auto max immediately after a zoom round trip", () => {
    const now = vi.spyOn(performance, "now")

    now.mockReturnValue(1_000)
    const layer = new HeatmapLayer({
      width: 200,
      height: 200,
      maxIntensity: "auto",
      aggregation: false,
    })
    layer.setPoints([{ x: 100, y: 100, value: 1 }])
    layer.update(stubRenderer)
    const baseline = layer.maxIntensity

    // Cross the estimator's throttle window while zooming in. A full
    // estimate at this intermediate radius used to become the next r²
    // rescale base, so returning to the original radius changed the domain.
    now.mockReturnValue(1_200)
    layer.setZoom(2)

    now.mockReturnValue(1_210)
    layer.setZoom(1)

    expect(layer.maxIntensity).toBeCloseTo(baseline, 8)

    layer.destroy()
    now.mockRestore()
  })

  it("keeps cached auto max across a settled zoom aggregation rebuild", () => {
    const now = vi.spyOn(performance, "now")

    now.mockReturnValue(1_000)
    const layer = new HeatmapLayer({
      width: 200,
      height: 200,
      radius: 25,
      maxIntensity: "auto",
      aggregation: true,
      worker: false,
    })

    layer.setPoints([
      { x: 10, y: 10, value: 1 },
      { x: 14, y: 10, value: 1 },
      { x: 20, y: 10, value: 1 },
    ])
    layer.update(stubRenderer)
    const baseline = layer.maxIntensity

    now.mockReturnValue(1_010)
    layer.setZoom(2)
    layer.update(stubRenderer)

    now.mockReturnValue(1_161)
    layer.update(stubRenderer)

    now.mockReturnValue(1_162)
    layer.update(stubRenderer)

    now.mockReturnValue(1_170)
    layer.setZoom(1)

    expect(layer.maxIntensity).toBeCloseTo(baseline, 8)

    layer.destroy()
    now.mockRestore()
  })

  it("eases a large normalization correction across frames", () => {
    const now = vi.spyOn(performance, "now")

    now.mockReturnValue(1_000)
    const layer = new HeatmapLayer({
      width: 200,
      height: 200,
      radius: 25,
      maxIntensity: "auto",
      aggregation: false,
    })
    layer.setPoints([{ x: 100, y: 100, value: 1 }])
    layer.update(floatStubRenderer)
    layer.setMaxIntensity(200)

    now.mockReturnValue(1_010)
    ;(layer as unknown as {
      _transitionMaxIntensity: (value: number) => void
    })._transitionMaxIntensity(2)
    const transitionStart = layer.maxIntensity

    now.mockReturnValue(1_070)
    layer.update(floatStubRenderer)
    const transitionMiddle = layer.maxIntensity

    now.mockReturnValue(1_131)
    layer.update(floatStubRenderer)
    const refined = layer.maxIntensity

    expect(transitionStart).toBe(200)
    expect(transitionMiddle).toBeLessThan(transitionStart)
    expect(transitionMiddle).toBeGreaterThan(refined)
    expect(refined).toBe(2)

    layer.destroy()
    now.mockRestore()
  })

  it("uses calibrated peak growth for an unseen radius", () => {
    const now = vi.spyOn(performance, "now")

    now.mockReturnValue(1_000)
    const layer = new HeatmapLayer({
      width: 200,
      height: 200,
      radius: 25,
      maxIntensity: "auto",
      aggregation: false,
    })
    layer.setPoints([
      { x: 90, y: 100, value: 1 },
      { x: 96, y: 100, value: 1 },
    ])
    layer.update(floatStubRenderer)

    now.mockReturnValue(1_010)
    layer.setZoom(0.1)

    expect(layer.maxIntensity).toBeGreaterThanOrEqual(1)
    expect(layer.maxIntensity).toBeLessThan(3)

    layer.destroy()
    now.mockRestore()
  })

  it("caps unseen-radius prediction at the total splat weight", () => {
    const layer = new HeatmapLayer({
      width: 200,
      height: 200,
      radius: 25,
      maxIntensity: "auto",
      aggregation: false,
    })
    const points = []

    for (let x = 0; x < 20; x++) {
      for (let y = 0; y < 20; y++) {
        points.push({ x: 10 + x * 4, y: 10 + y * 4, value: 1 })
      }
    }
    layer.setPoints(points)
    layer.update(floatStubRenderer)
    layer.setZoom(0.0001)

    expect(layer.maxIntensity).toBe(points.length)

    layer.destroy()
  })

  it("keeps auto max at or above the strongest individual point", () => {
    const now = vi.spyOn(performance, "now")

    now.mockReturnValue(1_000)
    const layer = new HeatmapLayer({
      width: 200,
      height: 200,
      maxIntensity: "auto",
      aggregation: false,
    })
    layer.setPoints([{ x: 100, y: 100, value: 4 }])
    layer.update(stubRenderer)

    now.mockReturnValue(1_010)
    layer.setZoom(10)

    expect(layer.maxIntensity).toBe(4)

    layer.destroy()
    now.mockRestore()
  })

  it("keeps a derived aggregation cell size in sync with radius changes", () => {
    const layer = new HeatmapLayer({
      width: 200,
      height: 200,
      radius: 32,
    })

    expect(layer.aggregationCellSize).toBe(8)

    layer.setZoom(2)

    expect(layer.aggregationCellSize).toBe(4)

    layer.setZoom(1)
    layer.setRadius(4)

    expect(layer.aggregationCellSize).toBe(1)
    layer.destroy()
  })

  it("refreshes derived aggregation during a sustained zoom gesture", () => {
    const now = vi.spyOn(performance, "now")

    now.mockReturnValue(1_000)
    const layer = new HeatmapLayer({
      width: 200,
      height: 200,
      radius: 25,
      maxIntensity: "auto",
      aggregation: true,
      worker: false,
      resolution: 1,
    })
    layer.setPoints([
      { x: 4.6, y: 10, value: 1 },
      { x: 8.9, y: 10, value: 1 },
    ])
    layer.update(stubRenderer)
    layer.update(stubRenderer)

    const source = layer as unknown as { _autoMaxSourceCount: number }

    expect(source._autoMaxSourceCount).toBe(2)

    for (const [time, zoom] of [
      [1_010, 1.1],
      [1_026, 1.2],
      [1_042, 1.3],
      [1_058, 1.4],
    ] as const) {
      now.mockReturnValue(time)
      layer.setZoom(zoom)
      layer.update(stubRenderer)
    }

    // The first replacement eases for 80 ms; the latest requested cell size
    // submits immediately after that transition and lands on the next frame.
    now.mockReturnValue(1_106)
    layer.update(stubRenderer)
    now.mockReturnValue(1_107)
    layer.update(stubRenderer)

    expect(source._autoMaxSourceCount).toBe(1)

    layer.destroy()
    now.mockRestore()
  })

  it("eases each derived aggregation replacement across zoom frames", () => {
    const now = vi.spyOn(performance, "now")

    now.mockReturnValue(1_000)
    const layer = new HeatmapLayer({
      width: 200,
      height: 200,
      radius: 25,
      maxIntensity: 1,
      aggregation: true,
      worker: false,
      resolution: 1,
    })
    layer.setPoints([
      { x: 4.6, y: 10, value: 1 },
      { x: 8.9, y: 10, value: 1 },
    ])
    layer.update(stubRenderer)
    layer.update(stubRenderer)

    const state = layer as unknown as {
      _colorize: { intensityMix: number }
      _zoomAggregationTransitionActive: boolean
      _zoomAggregationTransitionTargetRt: unknown
    }

    now.mockReturnValue(1_010)
    layer.setZoom(1.2)
    layer.update(stubRenderer)

    now.mockReturnValue(1_011)
    layer.update(stubRenderer)

    expect(state._zoomAggregationTransitionActive).toBe(true)
    expect(state._colorize.intensityMix).toBe(0)

    now.mockReturnValue(1_051)
    layer.update(stubRenderer)

    expect(state._colorize.intensityMix).toBeGreaterThan(0)
    expect(state._colorize.intensityMix).toBeLessThan(1)

    now.mockReturnValue(1_092)
    layer.update(stubRenderer)

    expect(state._zoomAggregationTransitionActive).toBe(false)
    expect(state._zoomAggregationTransitionTargetRt).toBeNull()
    expect(state._colorize.intensityMix).toBe(1)

    layer.destroy()
    now.mockRestore()
  })

  it("eases derived aggregation replacements with decay enabled", () => {
    const now = vi.spyOn(performance, "now")

    now.mockReturnValue(1_000)
    const layer = new HeatmapLayer({
      width: 200,
      height: 200,
      radius: 25,
      maxIntensity: 1,
      aggregation: true,
      worker: false,
      resolution: 1,
      decay: 0.02,
    })
    layer.setPoints([
      { x: 4.6, y: 10, value: 1 },
      { x: 8.9, y: 10, value: 1 },
    ])
    layer.update(stubRenderer)

    const state = layer as unknown as {
      _colorize: { intensityMix: number }
      _zoomAggregationTransitionActive: boolean
    }

    now.mockReturnValue(1_010)
    layer.setZoom(1.2)
    layer.update(stubRenderer)

    expect(state._zoomAggregationTransitionActive).toBe(true)
    expect(state._colorize.intensityMix).toBe(0)

    now.mockReturnValue(1_091)
    layer.update(stubRenderer)

    expect(state._zoomAggregationTransitionActive).toBe(false)
    expect(state._colorize.intensityMix).toBe(1)

    layer.destroy()
    now.mockRestore()
  })

  it("releases an active zoom transition when targets resize", () => {
    const now = vi.spyOn(performance, "now")

    now.mockReturnValue(1_000)
    const layer = new HeatmapLayer({
      width: 200,
      height: 200,
      radius: 25,
      maxIntensity: 1,
      aggregation: true,
      worker: false,
      resolution: 1,
    })
    layer.setPoints([
      { x: 4.6, y: 10, value: 1 },
      { x: 8.9, y: 10, value: 1 },
    ])
    layer.update(stubRenderer)
    layer.update(stubRenderer)

    const state = layer as unknown as {
      _colorize: { intensityMix: number }
      _zoomAggregationTransitionActive: boolean
      _zoomAggregationTransitionFromRt: unknown
    }

    now.mockReturnValue(1_010)
    layer.setZoom(1.2)
    layer.update(stubRenderer)
    now.mockReturnValue(1_011)
    layer.update(stubRenderer)

    expect(state._zoomAggregationTransitionActive).toBe(true)

    layer.resize(240, 180)

    expect(state._zoomAggregationTransitionActive).toBe(false)
    expect(state._zoomAggregationTransitionFromRt).toBeNull()
    expect(state._colorize.intensityMix).toBe(1)
    expect(() => layer.update(stubRenderer)).not.toThrow()

    layer.destroy()
    now.mockRestore()
  })

  it("keeps final zoom refinement pending across an intermediate aggregation", () => {
    const now = vi.spyOn(performance, "now")

    now.mockReturnValue(1_000)
    const layer = new HeatmapLayer({
      width: 200,
      height: 200,
      radius: 25,
      maxIntensity: "auto",
      aggregation: true,
      worker: false,
      resolution: 1,
    })
    layer.setPoints([
      { x: 4.6, y: 10, value: 1 },
      { x: 8.9, y: 10, value: 1 },
    ])
    layer.update(stubRenderer)
    layer.update(stubRenderer)

    const state = layer as unknown as { _autoMaxZoomPending: boolean }

    now.mockReturnValue(1_010)
    layer.setZoom(1.1)
    layer.update(stubRenderer)

    now.mockReturnValue(1_011)
    layer.setZoom(1.2)
    layer.update(stubRenderer)

    expect(state._autoMaxZoomPending).toBe(true)

    now.mockReturnValue(1_091)
    layer.update(stubRenderer)
    now.mockReturnValue(1_092)
    layer.update(stubRenderer)

    expect(state._autoMaxZoomPending).toBe(false)

    layer.destroy()
    now.mockRestore()
  })

  it("defers adaptive resolution changes until zoom aggregation replacement is ready", () => {
    const now = vi.spyOn(performance, "now")

    now.mockReturnValue(1_000)
    const layer = new HeatmapLayer({
      width: 200,
      height: 200,
      maxIntensity: 1,
      aggregation: true,
      worker: false,
      resolution: "adaptive",
    })
    layer.setPoints([
      { x: 80, y: 100, value: 1 },
      { x: 120, y: 100, value: 1 },
    ])
    layer.update(stubRenderer)

    for (let frame = 1; frame <= 6; frame++) {
      now.mockReturnValue(1_000 + frame * 25)
      layer.update(stubRenderer)
    }

    now.mockReturnValue(1_175)
    layer.setZoom(0.85)
    layer.update(stubRenderer)

    now.mockReturnValue(1_350)
    layer.update(stubRenderer)

    expect(layer.currentResolution).toBe(1)

    now.mockReturnValue(1_375)
    layer.update(stubRenderer)
    expect(layer.currentResolution).toBe(1)

    now.mockReturnValue(1_430)
    layer.update(stubRenderer)
    now.mockReturnValue(1_455)
    layer.update(stubRenderer)
    expect(layer.currentResolution).toBe(0.85)

    layer.destroy()
    now.mockRestore()
  })

  it("preserves an explicitly configured aggregation cell size", () => {
    const layer = new HeatmapLayer({
      width: 200,
      height: 200,
      radius: 32,
      aggregationCellSize: 6,
    })

    layer.setRadius(4)

    expect(layer.aggregationCellSize).toBe(6)
    layer.destroy()
  })

  it("converges auto normalization after a direct radius change", () => {
    const now = vi.spyOn(performance, "now")
    now.mockReturnValue(1_000)
    const layer = new HeatmapLayer({
      width: 128,
      height: 128,
      radius: 32,
      maxIntensity: "auto",
      aggregation: false,
    })
    const points = []

    for (let y = 0; y < 8; y++) {
      for (let x = 0; x < 8; x++) {
        points.push({ x: 48 + x, y: 48 + y, value: 1 })
      }
    }
    layer.setPoints(points)
    layer.update(stubRenderer)

    now.mockReturnValue(1_010)
    layer.setRadius(4)
    now.mockReturnValue(1_161)
    layer.update(stubRenderer)

    expect(layer.maxIntensity).toBeCloseTo(16.78125, 5)

    layer.destroy()
    now.mockRestore()
  })

  it("computes the current data domain when switching back to auto", () => {
    const layer = new HeatmapLayer({
      width: 100,
      height: 100,
      maxIntensity: 123,
      aggregation: false,
    })

    layer.setPoints([{ x: 10, y: 10, value: 7 }])
    layer.update(stubRenderer)
    layer.setMaxIntensity("auto")

    expect(layer.maxIntensity).toBe(7)

    layer.destroy()
  })

  it("throttles repeated auto normalization for streaming replacements", () => {
    const now = vi.spyOn(performance, "now")

    now.mockReturnValue(1_000)
    const layer = new HeatmapLayer({
      width: 100,
      height: 100,
      maxIntensity: "auto",
      aggregation: false,
    })

    layer.setRaw(new Float32Array([10, 10, 1]))
    layer.update(stubRenderer)
    expect(layer.maxIntensity).toBe(1)

    now.mockReturnValue(1_010)
    layer.setRaw(new Float32Array([10, 10, 10]))
    layer.update(stubRenderer)
    expect(layer.maxIntensity).toBe(1)

    now.mockReturnValue(1_251)
    layer.update(stubRenderer)
    expect(layer.maxIntensity).toBe(10)

    layer.destroy()
    now.mockRestore()
  })
})
