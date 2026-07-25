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
function setWorldTransform(layer: HeatmapLayer, scale: number, rotation = 0): void {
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
})
