import { DOMAdapter } from "pixi.js"
import { describe, expect, it } from "vitest"

import { HeatmapLayer } from "../src/HeatmapLayer"

DOMAdapter.set({
  ...DOMAdapter.get(),
  createCanvas: () => ({ getContext: () => null }),
} as never)

describe("HeatmapLayer point validation", () => {
  it("rejects non-finite object coordinates and values", () => {
    const layer = new HeatmapLayer({ width: 100, height: 100 })

    expect(() => layer.setPoints([{ x: Number.NaN, y: 10, value: 1 }])).toThrow(
      /x.*finite/,
    )
    expect(() =>
      layer.setPoints([{ x: 10, y: Number.POSITIVE_INFINITY, value: 1 }]),
    ).toThrow(/y.*finite/)
    expect(() =>
      layer.setPoints([{ x: 10, y: 10, value: Number.NaN }]),
    ).toThrow(/value.*finite/)

    layer.destroy()
  })

  it("rejects finite numbers that overflow Float32 storage", () => {
    const layer = new HeatmapLayer({ width: 100, height: 100 })

    expect(() => layer.setPoints([{ x: 1e100, y: 10, value: 1 }])).toThrow(
      /x.*Float32/,
    )
    expect(() => layer.setPoints([{ x: 10, y: -1e100, value: 1 }])).toThrow(
      /y.*Float32/,
    )
    expect(() => layer.addPoint({ x: 10, y: 10, value: 1e100 })).toThrow(
      /value.*Float32/,
    )

    layer.destroy()
  })

  it("rejects negative object values on replacement and append", () => {
    const layer = new HeatmapLayer({ width: 100, height: 100 })

    expect(() => layer.setPoints([{ x: 10, y: 10, value: -1 }])).toThrow(
      /value.*non-negative/,
    )
    expect(() => layer.addPoint({ x: 10, y: 10, value: -1 })).toThrow(
      /value.*non-negative/,
    )

    layer.destroy()
  })

  it("rejects non-finite and negative raw triples", () => {
    const layer = new HeatmapLayer({ width: 100, height: 100 })

    expect(() => layer.setRaw(new Float32Array([Number.NaN, 10, 1]))).toThrow(
      /x.*finite/,
    )
    expect(() => layer.setRaw(new Float32Array([10, 10, -1]))).toThrow(
      /value.*non-negative/,
    )

    layer.destroy()
  })

  it("accepts zero-valued points without retaining density records", () => {
    const layer = new HeatmapLayer({ width: 100, height: 100 })

    expect(() => layer.setRaw(new Float32Array([10, 10, 0]))).not.toThrow()
    expect(() => layer.addPoint({ x: 20, y: 20, value: 0 })).not.toThrow()

    const store = Reflect.get(layer, "_store") as { count: number }

    expect(store.count).toBe(0)

    layer.destroy()
  })

  it("preserves the current store when replacement validation fails", () => {
    const layer = new HeatmapLayer({ width: 100, height: 100 })

    layer.setRaw(new Float32Array([10, 20, 3]))

    expect(() =>
      layer.setPoints([
        { x: 30, y: 40, value: 2 },
        { x: 50, y: 60, value: Number.NaN },
      ]),
    ).toThrow(/value.*finite/)

    const store = Reflect.get(layer, "_store") as {
      count: number
      data: Float32Array
    }

    expect(store.count).toBe(1)
    expect(Array.from(store.data.subarray(0, 3))).toEqual([10, 20, 3])

    layer.destroy()
  })

  it("keeps aggregate storage unchanged when a batch fails validation", () => {
    const layer = new HeatmapLayer({
      width: 100,
      height: 100,
      pointStorage: "aggregate",
      aggregationCellSize: 4,
    })

    layer.addPoints(new Float32Array([10, 20, 3]))

    expect(() =>
      layer.addPoints(
        new Float32Array([30, 40, 2, Number.NaN, 60, 1]),
      ),
    ).toThrow(/x.*Float32/)
    expect(layer.pointCount).toBe(1)

    layer.destroy()
  })
})
