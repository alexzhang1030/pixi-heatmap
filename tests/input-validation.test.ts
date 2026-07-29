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

  it("adopts trusted retained snapshots with O(1) metadata checks", () => {
    const layer = new HeatmapLayer({
      width: 100,
      height: 100,
      aggregation: false,
    })
    const points = new Float32Array([10, 20, 2, 30, 40, 8])

    layer.setRawTrusted(points, {
      count: 2,
      totalWeight: 10,
      minWeight: 2,
      maxWeight: 8,
      geometricMeanWeight: 4,
    })

    const store = Reflect.get(layer, "_store") as {
      data: Float32Array
    }

    expect(store.data).toBe(points)
    expect(layer.pointCount).toBe(2)
    expect(layer.totalWeight).toBe(10)

    layer.destroy()
  })

  it("requires retained storage with decay zero for trusted snapshots", () => {
    const options = {
      count: 1,
      totalWeight: 1,
      minWeight: 1,
      maxWeight: 1,
      geometricMeanWeight: 1,
    }
    const aggregate = new HeatmapLayer({
      width: 100,
      height: 100,
      pointStorage: "aggregate",
    })
    const decaying = new HeatmapLayer({
      width: 100,
      height: 100,
      decay: 0.1,
    })

    expect(() =>
      aggregate.setRawTrusted(new Float32Array([10, 20, 1]), options),
    ).toThrow(/pointStorage 'retained'/)
    expect(() =>
      decaying.setRawTrusted(new Float32Array([10, 20, 1]), options),
    ).toThrow(/decay 0/)

    aggregate.destroy()
    decaying.destroy()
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
