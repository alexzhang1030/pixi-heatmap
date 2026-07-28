import { DOMAdapter } from "pixi.js"
import { describe, expect, it } from "vitest"

import { HeatmapLayer } from "../src/HeatmapLayer"

DOMAdapter.set({
  ...DOMAdapter.get(),
  createCanvas: () => ({ getContext: () => null }),
} as never)

describe("HeatmapLayer option validation", () => {
  it.each([
    [{ width: 0, height: 100 }, "width"],
    [{ width: 100, height: Number.NaN }, "height"],
    [{ width: 100, height: 100, radius: 0 }, "radius"],
    [{ width: 100, height: 100, resolution: 0 }, "resolution"],
    [
      { width: 100, height: 100, aggregationCellSize: 0 },
      "aggregationCellSize",
    ],
    [{ width: 100, height: 100, maxIntensity: 0 }, "maxIntensity"],
    [{ width: 100, height: 100, decay: -0.1 }, "decay"],
    [{ width: 100, height: 100, decay: 1.1 }, "decay"],
    [{ width: 100, height: 100, minOpacity: 1.1 }, "minOpacity"],
    [{ width: 100, height: 100, minZoom: 0 }, "minZoom"],
    [{ width: 100, height: 100, maxZoom: Number.POSITIVE_INFINITY }, "maxZoom"],
  ] as const)("rejects invalid %s", (options, field) => {
    expect(() => new HeatmapLayer(options)).toThrow(
      new RegExp(`${field}.*finite|${field}.*between`),
    )
  })

  it("accepts inclusive unit-interval endpoints", () => {
    const layer = new HeatmapLayer({
      width: 100,
      height: 100,
      decay: 1,
      minOpacity: 1,
    })

    layer.destroy()
  })

  it("requires minZoom to be at or below maxZoom", () => {
    expect(
      () =>
        new HeatmapLayer({
          width: 100,
          height: 100,
          minZoom: 2,
          maxZoom: 1,
        }),
    ).toThrow(/minZoom.*maxZoom/)
  })

  it("rejects the unsupported mean aggregation mode", () => {
    expect(
      () =>
        new HeatmapLayer({
          width: 100,
          height: 100,
          aggregationMode: "mean" as never,
        }),
    ).toThrow(/aggregationMode.*sum/)
  })

  it("validates runtime numeric setters", () => {
    const layer = new HeatmapLayer({ width: 100, height: 100 })

    expect(() => layer.setZoom(0)).toThrow(/zoom.*finite/)
    expect(() => layer.setRadius(Number.POSITIVE_INFINITY)).toThrow(
      /radius.*finite/,
    )
    expect(() => layer.setMaxIntensity(-1)).toThrow(/maxIntensity.*finite/)
    expect(() => layer.setMinOpacity(-0.1)).toThrow(/minOpacity.*between/)
    expect(() => layer.resize(-1, 100)).toThrow(/width.*finite/)
    expect(() => layer.resize(100, Number.NaN)).toThrow(/height.*finite/)

    layer.destroy()
  })
})
