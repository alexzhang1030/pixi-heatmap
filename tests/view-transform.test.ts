import { DOMAdapter } from "pixi.js"
import { describe, expect, it } from "vitest"

import { HeatmapLayer } from "../src/HeatmapLayer"

DOMAdapter.set({
  ...DOMAdapter.get(),
  createCanvas: () => ({ getContext: () => null }),
} as never)

interface ViewPoint {
  x: number
  y: number
}

function localPointAt(
  layer: HeatmapLayer,
  parentX: number,
  parentY: number,
): ViewPoint {
  layer.updateLocalTransform()

  return layer.localTransform.applyInverse({ x: parentX, y: parentY }, {
    x: 0,
    y: 0,
  })
}

describe("HeatmapLayer manual view transforms", () => {
  it("moves to an absolute position and by a relative delta", () => {
    const layer = new HeatmapLayer({ width: 100, height: 80 })

    layer.moveTo(40, 25)
    layer.moveBy(-10, 15)

    expect(layer.position.x).toBe(30)
    expect(layer.position.y).toBe(40)
    layer.destroy()
  })

  it("zooms around a parent-space anchor and updates kernel zoom", () => {
    const layer = new HeatmapLayer({ width: 100, height: 80 })
    const anchor = { x: 120, y: 75 }

    layer.moveTo(20, 10)
    const localBefore = localPointAt(layer, anchor.x, anchor.y)

    layer.zoomTo(2, anchor.x, anchor.y)
    const localAfterZoomTo = localPointAt(layer, anchor.x, anchor.y)

    expect(localAfterZoomTo.x).toBeCloseTo(localBefore.x, 8)
    expect(localAfterZoomTo.y).toBeCloseTo(localBefore.y, 8)
    expect(layer.scale.x).toBe(2)
    expect(layer.scale.y).toBe(2)
    expect(layer.zoom).toBeCloseTo(2, 8)

    layer.zoomBy(0.5, anchor.x, anchor.y)
    const localAfterZoomBy = localPointAt(layer, anchor.x, anchor.y)

    expect(localAfterZoomBy.x).toBeCloseTo(localBefore.x, 8)
    expect(localAfterZoomBy.y).toBeCloseTo(localBefore.y, 8)
    expect(layer.scale.x).toBe(1)
    expect(layer.scale.y).toBe(1)
    expect(layer.zoom).toBeCloseTo(1, 8)
    layer.destroy()
  })

  it("keeps display scale independent from effective zoom bounds", () => {
    const layer = new HeatmapLayer({
      width: 100,
      height: 80,
      minZoom: 0.5,
      maxZoom: 2,
    })

    layer.zoomTo(0.25)
    expect(layer.scale.x).toBe(0.25)
    expect(layer.zoom).toBe(0.5)

    layer.zoomTo(4)
    expect(layer.scale.x).toBe(4)
    expect(layer.zoom).toBe(2)

    layer.destroy()
  })

  it("rotates around a parent-space anchor", () => {
    const layer = new HeatmapLayer({ width: 100, height: 80 })
    const anchor = { x: 90, y: 60 }

    layer.moveTo(15, 25)
    const localBefore = localPointAt(layer, anchor.x, anchor.y)

    layer.rotateTo(Math.PI / 4, anchor.x, anchor.y)
    const localAfterRotateTo = localPointAt(layer, anchor.x, anchor.y)

    expect(localAfterRotateTo.x).toBeCloseTo(localBefore.x, 8)
    expect(localAfterRotateTo.y).toBeCloseTo(localBefore.y, 8)
    expect(layer.rotation).toBeCloseTo(Math.PI / 4, 8)

    layer.rotateBy(-Math.PI / 4, anchor.x, anchor.y)
    const localAfterRotateBy = localPointAt(layer, anchor.x, anchor.y)

    expect(localAfterRotateBy.x).toBeCloseTo(localBefore.x, 8)
    expect(localAfterRotateBy.y).toBeCloseTo(localBefore.y, 8)
    expect(layer.rotation).toBeCloseTo(0, 8)
    layer.destroy()
  })

  it("sets display opacity and validates transform inputs", () => {
    const layer = new HeatmapLayer({ width: 100, height: 80 })

    layer.setOpacity(0.35)

    expect(layer.alpha).toBe(0.35)
    expect(() => layer.setOpacity(1.1)).toThrow(RangeError)
    expect(() => layer.moveTo(Number.NaN, 0)).toThrow(RangeError)
    expect(() => layer.moveBy(0, Number.POSITIVE_INFINITY)).toThrow(RangeError)
    expect(() => layer.zoomTo(0)).toThrow(RangeError)
    expect(() => layer.zoomBy(-1)).toThrow(RangeError)
    expect(() => layer.rotateTo(Number.NaN)).toThrow(RangeError)
    expect(() => layer.rotateBy(Number.POSITIVE_INFINITY)).toThrow(RangeError)
    layer.destroy()
  })
})
