import { DOMAdapter } from "pixi.js"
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

// Pixi only writes worldTransform during a real render pass, so the tests
// set it directly — _trackWorldZoom reads it, it never computes it.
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

  it("re-estimates an 'auto' maxIntensity when the zoom changes the kernel radius", () => {
    const layer = new HeatmapLayer({
      width: 200,
      height: 200,
      maxIntensity: "auto",
      aggregation: false,
    })

    // 6-unit grid: at radius 25 (zoom 1) each kernel covers ~50 points, at
    // radius 25/8 (zoom 8) barely one — the auto estimate must drop.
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

    setWorldTransform(layer, 8)
    layer.update(stubRenderer)
    const maxAtZoom8 = (layer as never as { _maxIntensity: number })
      ._maxIntensity

    expect(maxAtZoom1).toBeGreaterThan(1)
    expect(maxAtZoom8).toBeLessThan(maxAtZoom1)

    layer.destroy()
  })

  it("rescales an 'auto' maxIntensity by r² instantly on zoom change (no 250 ms step)", () => {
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

    // This zoom change lands inside the 250 ms throttle window, so the full
    // estimate is deferred — but the max must still move instantly by
    // (r_new/r_old)² = (zoom_old/zoom_new)², or the field visibly steps.
    setWorldTransform(layer, 2)
    layer.update(stubRenderer)
    const maxAtZoom2 = (layer as never as { _maxIntensity: number })
      ._maxIntensity

    expect(maxAtZoom2).toBeCloseTo(maxAtZoom1 / 4, 8)

    layer.destroy()
  })

  it("keeps a derived aggregation cell size in sync with radius changes", () => {
    const layer = new HeatmapLayer({
      width: 200,
      height: 200,
      radius: 32,
    })

    expect(layer.aggregationCellSize).toBe(8)

    layer.setRadius(4)

    expect(layer.aggregationCellSize).toBe(1)
    layer.destroy()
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
