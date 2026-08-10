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

interface AutoMaxSampleState {
  snapshotKey: string
  radius: number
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

    expect(maxAtZoom1).toBeGreaterThan(1.9)
    expect(maxAtZoom1).toBeLessThan(2)
    expect(maxAfterSettle).toBeGreaterThan(1.7)
    expect(maxAfterSettle).toBeLessThan(1.85)
    expect(maxDuringZoom).toBeCloseTo(maxAfterSettle, 8)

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

    expect(layer.maxIntensity).toBeGreaterThan(2.8)
    expect(layer.maxIntensity).toBeLessThan(2.9)

    now.mockReturnValue(1_010)
    setWorldTransform(layer, 2)
    layer.update(stubRenderer)
    const maxDuringZoom = layer.maxIntensity

    now.mockReturnValue(1_161)
    layer.update(stubRenderer)
    const maxAfterSettle = layer.maxIntensity

    // The first two source points aggregate to one splat at (12, 10) with
    // weight 2. The rgba8 fallback follows its quantized accumulated peak.
    expect(maxAfterSettle).toBeGreaterThan(2.45)
    expect(maxAfterSettle).toBeLessThan(2.5)
    expect(maxDuringZoom).toBeCloseTo(maxAfterSettle, 8)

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

    expect(sameCell).toBeCloseTo(1.992156862745098, 8)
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

    expect(maxAtZoom2 / maxAtZoom1).toBeGreaterThan(0.26)
    expect(maxAtZoom2 / maxAtZoom1).toBeLessThan(0.29)

    layer.destroy()
  })

  it("precalibrates density for zooming toward a smaller radius", () => {
    const layer = new HeatmapLayer({
      width: 200,
      height: 200,
      radius: 32,
      maxIntensity: "auto",
      aggregation: false,
    })

    layer.setPoints([
      { x: 90, y: 100, value: 1 },
      { x: 96, y: 100, value: 1 },
    ])
    layer.update(floatStubRenderer)

    const samples = (layer as unknown as {
      _autoMaxSamples: AutoMaxSampleState[]
    })._autoMaxSamples

    expect(samples.some((sample) => sample.radius === 8)).toBe(true)

    layer.destroy()
  })

  it("precalibrates the configured zoom range and keeps bounded interpolation settled", () => {
    const now = vi.spyOn(performance, "now")

    now.mockReturnValue(1_000)
    const layer = new HeatmapLayer({
      width: 200,
      height: 200,
      radius: 32,
      minZoom: 0.2,
      maxZoom: 8,
      maxIntensity: "auto",
      aggregation: false,
    })
    layer.setPoints([
      { x: 90, y: 100, value: 1 },
      { x: 96, y: 100, value: 1 },
    ])
    layer.update(floatStubRenderer)

    const state = layer as unknown as {
      _autoMaxSamples: AutoMaxSampleState[]
      _autoMaxZoomPending: boolean
      _autoMaxTransitionEndAt: number
    }

    expect(state._autoMaxSamples.some((sample) => sample.radius === 4)).toBe(
      true,
    )
    expect(state._autoMaxSamples.some((sample) => sample.radius === 160)).toBe(
      true,
    )

    now.mockReturnValue(1_010)
    layer.setZoom(8)
    const maxAtBound = layer.maxIntensity

    expect(state._autoMaxZoomPending).toBe(false)
    expect(state._autoMaxTransitionEndAt).toBe(0)

    now.mockReturnValue(1_500)
    layer.update(floatStubRenderer)

    expect(layer.maxIntensity).toBeCloseTo(maxAtBound, 8)
    expect(state._autoMaxTransitionEndAt).toBe(0)

    layer.destroy()
    now.mockRestore()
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

  it("eases normalization corrections across frames", () => {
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
    })._transitionMaxIntensity(190)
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
    expect(refined).toBe(190)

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
    layer.setPoints(
      Array.from({ length: 16_400 }, (_, index) => ({
        x: index % 2 === 0 ? 4.6 : 8.9,
        y: 10,
        value: 1,
      })),
    )
    layer.update(stubRenderer)
    layer.update(stubRenderer)

    const source = layer as unknown as { _autoMaxSourceCount: number }

    expect(source._autoMaxSourceCount).toBe(16_404)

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

    now.mockReturnValue(1_059)
    layer.update(stubRenderer)

    expect(source._autoMaxSourceCount).toBe(16_406)

    layer.destroy()
    now.mockRestore()
  })

  it("keeps small radius-following datasets on their raw splat source", () => {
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
    layer.setPoints(
      Array.from({ length: 40 }, (_, index) => ({
        x: index % 2 === 0 ? 4.6 : 8.9,
        y: 10,
        value: 1,
      })),
    )
    layer.update(stubRenderer)
    layer.update(stubRenderer)

    const state = layer as unknown as {
      _aggregationZoomPending: boolean
      _autoMaxSourceCount: number
    }

    expect(state._autoMaxSourceCount).toBe(0)

    now.mockReturnValue(1_010)
    layer.setZoom(1.2)
    layer.update(stubRenderer)

    expect(state._aggregationZoomPending).toBe(false)
    expect(state._autoMaxSourceCount).toBe(0)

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
    layer.setPoints(
      Array.from({ length: 16_400 }, (_, index) => ({
        x: index % 2 === 0 ? 4.6 : 8.9,
        y: 10,
        value: 1,
      })),
    )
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

    now.mockReturnValue(1_026)
    layer.update(stubRenderer)
    now.mockReturnValue(1_027)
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
    layer.setPoints(
      Array.from({ length: 16_400 }, (_, index) => ({
        x: index % 2 === 0 ? 80 : 120,
        y: 100,
        value: 1,
      })),
    )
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
    expect(layer.currentResolution).toBe(0.85)

    layer.destroy()
    now.mockRestore()
  })

  it("holds auto-optimized resolution throughout transform activity", () => {
    const now = vi.spyOn(performance, "now")

    now.mockReturnValue(1_000)
    const layer = new HeatmapLayer({
      width: 200,
      height: 200,
      minZoom: 1,
      maxZoom: 4,
      optimization: "auto",
      aggregation: false,
      maxIntensity: 1,
    })

    try {
      layer.setRaw(new Float32Array([100, 100, 1]))
      layer.update(stubRenderer)

      for (let frame = 1; frame <= 12; frame++) {
        now.mockReturnValue(1_000 + frame * 25)
        setWorldTransform(layer, 1 + frame * 0.01)
        layer.update(stubRenderer)
      }

      expect(layer.currentResolution).toBe(1)

      for (let frame = 13; frame <= 20; frame++) {
        now.mockReturnValue(1_000 + frame * 25)
        layer.update(stubRenderer)
      }

      expect(layer.currentResolution).toBe(1)

      for (let frame = 21; frame <= 28; frame++) {
        now.mockReturnValue(1_000 + frame * 25)
        layer.update(stubRenderer)
      }

      expect(layer.currentResolution).toBe(0.85)
    } finally {
      layer.destroy()
      now.mockRestore()
    }
  })

  it("recalibrates auto max for the applied adaptive resolution", () => {
    const now = vi.spyOn(performance, "now")

    now.mockReturnValue(1_000)
    const layer = new HeatmapLayer({
      width: 200,
      height: 200,
      maxIntensity: "auto",
      aggregation: false,
      resolution: "adaptive",
    })

    layer.setPoints([
      { x: 90, y: 100, value: 1 },
      { x: 96, y: 100, value: 1 },
    ])
    layer.update(floatStubRenderer)

    const state = layer as unknown as {
      _autoMaxSnapshotKey: string
      _autoMaxSamples: AutoMaxSampleState[]
    }
    const fullResolutionKey = state._autoMaxSnapshotKey

    expect(
      state._autoMaxSamples.some(
        (sample) => sample.snapshotKey === fullResolutionKey,
      ),
    ).toBe(true)

    for (let frame = 1; frame <= 8; frame++) {
      now.mockReturnValue(1_000 + frame * 25)
      layer.update(floatStubRenderer)
    }

    expect(layer.currentResolution).toBe(0.85)
    expect(state._autoMaxSnapshotKey).not.toBe(fullResolutionKey)
    expect(
      state._autoMaxSamples.some(
        (sample) => sample.snapshotKey === state._autoMaxSnapshotKey,
      ),
    ).toBe(true)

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

    expect(layer.maxIntensity).toBeGreaterThan(14)
    expect(layer.maxIntensity).toBeLessThan(16)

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

  it("maps sub-unit point values into the full automatic domain", () => {
    const layer = new HeatmapLayer({
      width: 100,
      height: 100,
      maxIntensity: "auto",
      aggregation: false,
    })

    layer.setPoints([{ x: 10, y: 10, value: 0.01 }])
    layer.update(stubRenderer)

    expect(layer.maxIntensity).toBeCloseTo(0.01, 6)

    layer.destroy()
  })

  it("scales legal high weights into the float16 accumulation range", () => {
    const layer = new HeatmapLayer({
      width: 100,
      height: 100,
      maxIntensity: "auto",
      aggregation: false,
      resolution: 1,
    })

    layer.setPoints([{ x: 50, y: 50, value: 70_000 }])
    layer.update(floatStubRenderer)

    const intensity = Reflect.get(layer, "_intensity") as {
      weightScale: number
    }

    expect(Number.isFinite(layer.maxIntensity)).toBe(true)
    expect(layer.maxIntensity).toBe(70_000)
    expect(intensity.weightScale).toBe(0.25)

    layer.destroy()
  })

  it("keeps repeated rgba8 contributions visible in automatic mode", () => {
    const layer = new HeatmapLayer({
      width: 100,
      height: 100,
      maxIntensity: "auto",
      aggregation: false,
      resolution: 1,
    })

    layer.setPoints(
      Array.from({ length: 1_000 }, () => ({
        x: 50,
        y: 50,
        value: 1,
      })),
    )
    layer.update(stubRenderer)

    const intensity = Reflect.get(layer, "_intensity") as {
      weightScale: number
    }

    expect(layer.maxIntensity).toBeGreaterThan(250)
    expect(intensity.weightScale).toBeGreaterThan(1 / 255)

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

  it("holds the previous domain until replacement calibration settles", () => {
    const now = vi.spyOn(performance, "now")
    const observations = []

    for (const [initialWeight, replacementWeight] of [
      [1, 10],
      [10, 1],
    ] as const) {
      now.mockReturnValue(1_000)
      const layer = new HeatmapLayer({
        width: 100,
        height: 100,
        minZoom: 0.5,
        maxZoom: 4,
        maxIntensity: "auto",
        aggregation: false,
      })

      layer.setRaw(new Float32Array([10.5, 10.5, initialWeight]))
      layer.update(stubRenderer)
      const beforeReplacement = layer.maxIntensity

      now.mockReturnValue(1_010)
      layer.setRaw(new Float32Array([10.5, 10.5, replacementWeight]))
      layer.setZoom(2)
      const afterZoom = layer.maxIntensity

      layer.update(stubRenderer)
      const afterReplacementFrame = layer.maxIntensity

      now.mockReturnValue(1_161)
      layer.update(stubRenderer)
      const afterZoomSettlement = layer.maxIntensity

      observations.push({
        beforeReplacement,
        afterZoom,
        afterReplacementFrame,
        afterZoomSettlement,
      })
      layer.destroy()
    }

    now.mockRestore()
    expect(observations).toEqual([
      {
        beforeReplacement: 1,
        afterZoom: 1,
        afterReplacementFrame: 1,
        afterZoomSettlement: 10,
      },
      {
        beforeReplacement: 10,
        afterZoom: 10,
        afterReplacementFrame: 10,
        afterZoomSettlement: 1,
      },
    ])
  })

  it("holds the previous domain until append calibration settles", () => {
    const now = vi.spyOn(performance, "now")

    now.mockReturnValue(1_000)
    const layer = new HeatmapLayer({
      width: 100,
      height: 100,
      minZoom: 0.5,
      maxZoom: 4,
      maxIntensity: "auto",
      aggregation: false,
    })

    layer.setRaw(new Float32Array([10.5, 10.5, 1]))
    layer.update(stubRenderer)

    now.mockReturnValue(1_010)
    layer.addPoint({ x: 10.5, y: 10.5, value: 9 })
    layer.setZoom(2)
    const afterZoom = layer.maxIntensity

    layer.update(stubRenderer)
    const afterAppendFrame = layer.maxIntensity

    now.mockReturnValue(1_161)
    layer.update(stubRenderer)
    const afterZoomSettlement = layer.maxIntensity

    layer.destroy()
    now.mockRestore()
    expect({ afterZoom, afterAppendFrame }).toEqual({
      afterZoom: 1,
      afterAppendFrame: 1,
    })
    expect(afterZoomSettlement).toBeGreaterThan(9.9)
    expect(afterZoomSettlement).toBeLessThanOrEqual(10)
  })
})
