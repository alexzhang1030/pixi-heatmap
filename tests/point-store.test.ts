import { describe, expect, it } from "vitest"

import { PointStore } from "../src/data/point-store"

describe("PointStore", () => {
  it("stores points as interleaved triples with default weight 1", () => {
    const store = new PointStore(4)

    store.setPoints([
      { x: 1, y: 2 },
      { x: 3, y: 4, value: 5 },
    ])

    expect(store.count).toBe(2)
    expect(Array.from(store.data.subarray(0, 6))).toEqual([1, 2, 1, 3, 4, 5])
  })

  it("tracks dirty ranges across setPoints and addPoint", () => {
    const store = new PointStore(8)

    expect(store.dirty).toBe(false)

    store.setPoints([
      { x: 0, y: 0 },
      { x: 1, y: 1 },
    ])
    expect(store.dirty).toBe(true)
    expect(store.dirtyMin).toBe(0)
    expect(store.dirtyMax).toBe(1)

    store.clearDirty()
    expect(store.dirty).toBe(false)

    store.addPoint({ x: 2, y: 2 })
    expect(store.dirtyMin).toBe(2)
    expect(store.dirtyMax).toBe(2)

    store.addPoint({ x: 3, y: 3 })
    expect(store.dirtyMin).toBe(2)
    expect(store.dirtyMax).toBe(3)
  })

  it("grows capacity by doubling and preserves data", () => {
    const store = new PointStore(2)

    expect(store.capacity).toBe(2)

    store.setPoints([
      { x: 1, y: 1 },
      { x: 2, y: 2 },
      { x: 3, y: 3 },
    ])

    expect(store.capacity).toBe(4)
    expect(store.count).toBe(3)

    store.addPoint({ x: 4, y: 4 })
    store.addPoint({ x: 5, y: 5 })
    expect(store.capacity).toBe(8)
    expect(store.count).toBe(5)
    expect(store.data[4 * 3]).toBe(5)
    expect(store.data[4 * 3 + 2]).toBe(1)
  })

  it("does not reallocate while within capacity", () => {
    const store = new PointStore(16)

    store.setPoints([{ x: 1, y: 1 }])

    const data = store.data

    store.setPoints([
      { x: 2, y: 2 },
      { x: 3, y: 3 },
    ])
    store.addPoint({ x: 4, y: 4 })

    expect(store.data).toBe(data)
  })

  it("setRaw writes triples without allocation", () => {
    const store = new PointStore(8)
    const raw = new Float32Array([7, 8, 9, 10, 11, 12])

    store.setRaw(raw, 2)

    expect(store.count).toBe(2)
    expect(Array.from(store.data.subarray(0, 6))).toEqual([7, 8, 9, 10, 11, 12])
    expect(store.dirtyMin).toBe(0)
    expect(store.dirtyMax).toBe(1)
  })

  it("adopts trusted raw snapshots without scanning or copying", () => {
    const store = new PointStore(2)
    const raw = new Float32Array([7, 8, 2, 10, 11, 8])
    const bornFrames = Reflect.get(store, "_bornFrames")

    store.setRawTrusted(raw, {
      count: 2,
      totalWeight: 10,
      minWeight: 2,
      maxWeight: 8,
      geometricMeanWeight: 4,
    })

    expect(store.data).toBe(raw)
    expect(store.count).toBe(2)
    expect(store.totalWeight).toBe(10)
    expect(store.minWeight).toBe(2)
    expect(store.maxWeight).toBe(8)
    expect(store.geometricMeanWeight).toBe(4)
    expect(store.dirtyMin).toBe(0)
    expect(store.dirtyMax).toBe(1)
    expect(Reflect.get(store, "_bornFrames")).toBe(bornFrames)
  })

  it("detaches a trusted snapshot before append writes", () => {
    const store = new PointStore(2)
    const raw = new Float32Array(9)

    raw.set([7, 8, 1, 10, 11, 1])
    store.setRawTrusted(raw, {
      count: 2,
      totalWeight: 2,
      minWeight: 1,
      maxWeight: 1,
      geometricMeanWeight: 1,
    })
    store.clearDirty()
    store.addPoint({ x: 13, y: 14, value: 2 })

    expect(store.data).not.toBe(raw)
    expect(Array.from(raw)).toEqual([7, 8, 1, 10, 11, 1, 0, 0, 0])
    expect(Array.from(store.data.subarray(0, 9))).toEqual([
      7, 8, 1, 10, 11, 1, 13, 14, 2,
    ])
  })

  it("releases borrowed snapshot storage on clear", () => {
    const store = new PointStore(2)
    const raw = new Float32Array(3_000)

    store.setRawTrusted(raw, {
      count: 1_000,
      totalWeight: 1_000,
      minWeight: 1,
      maxWeight: 1,
      geometricMeanWeight: 1,
    })
    store.clear()

    expect(store.data).not.toBe(raw)
    expect(store.capacity).toBe(2)
    expect(store.count).toBe(0)
  })

  it("validates trusted snapshot structure and statistics", () => {
    const store = new PointStore(2)
    const valid = {
      count: 1,
      totalWeight: 2,
      minWeight: 2,
      maxWeight: 2,
      geometricMeanWeight: 2,
    }

    expect(() =>
      store.setRawTrusted(new Float32Array(4), valid),
    ).toThrow(/complete-triple/)
    expect(() =>
      store.setRawTrusted(new Float32Array(3), {
        ...valid,
        minWeight: 0,
      }),
    ).toThrow(/positive weights/)
    expect(() =>
      store.setRawTrusted(new Float32Array(0), {
        count: 0,
        totalWeight: 1,
        minWeight: 0,
        maxWeight: 0,
        geometricMeanWeight: 0,
      }),
    ).toThrow(/empty trusted snapshot/)
  })

  it("appends object batches with one capacity growth and one dirty range", () => {
    const store = new PointStore(2)

    store.setPoints([{ x: 1, y: 1, value: 1 }])
    store.clearDirty()
    store.addPoints([
      { x: 2, y: 2, value: 2 },
      { x: 3, y: 3, value: 0 },
      { x: 4, y: 4, value: 4 },
    ])

    expect(store.count).toBe(3)
    expect(store.capacity).toBe(4)
    expect(store.appendOnly).toBe(true)
    expect(store.dirtyMin).toBe(1)
    expect(store.dirtyMax).toBe(2)
    expect(Array.from(store.data.subarray(0, 9))).toEqual([
      1, 1, 1, 2, 2, 2, 4, 4, 4,
    ])
  })

  it("appends typed batches atomically", () => {
    const store = new PointStore(4)

    store.addRaw(new Float32Array([1, 2, 3, 4, 5, 6]))

    expect(store.count).toBe(2)
    expect(store.totalWeight).toBe(9)
    expect(() =>
      store.addRaw(
        new Float32Array([7, 8, 1, Number.NaN, 10, 1]),
      ),
    ).toThrow(RangeError)
    expect(store.count).toBe(2)
    expect(store.totalWeight).toBe(9)
  })

  it("tracks the positive weight range across replacement and append", () => {
    const store = new PointStore(8)

    store.setPoints([
      { x: 1, y: 1, value: 4 },
      { x: 2, y: 2, value: 0.25 },
    ])

    expect(store.totalWeight).toBe(4.25)
    expect(store.minWeight).toBe(0.25)
    expect(store.maxWeight).toBe(4)
    expect(store.geometricMeanWeight).toBe(1)

    store.addPoint({ x: 3, y: 3, value: 0.125 })

    expect(store.totalWeight).toBe(4.375)
    expect(store.minWeight).toBe(0.125)
    expect(store.maxWeight).toBe(4)
    expect(store.geometricMeanWeight).toBe(0.5)
  })

  it("drops zero-weight points from every ingestion path", () => {
    const store = new PointStore(8)

    store.setPoints([
      { x: 1, y: 2, value: 0 },
      { x: 3, y: 4, value: 5 },
    ])

    expect(store.count).toBe(1)
    expect(Array.from(store.data.subarray(0, 3))).toEqual([3, 4, 5])

    store.setRaw(new Float32Array([6, 7, 0, 8, 9, 10]), 2)

    expect(store.count).toBe(1)
    expect(Array.from(store.data.subarray(0, 3))).toEqual([8, 9, 10])

    store.clearDirty()
    store.addPoint({ x: 11, y: 12, value: 0 })

    expect(store.count).toBe(1)
    expect(store.dirty).toBe(false)
  })

  it("keeps the active count stable when zero weight crosses 16,384 records", () => {
    const activeCount = 16_384
    const raw = new Float32Array((activeCount + 1) * 3)

    for (let index = 0; index < activeCount; index++) {
      raw[index * 3] = index
      raw[index * 3 + 1] = index % 128
      raw[index * 3 + 2] = 1
    }
    raw[activeCount * 3] = 10
    raw[activeCount * 3 + 1] = 20
    raw[activeCount * 3 + 2] = 0

    const store = new PointStore()

    store.setRaw(raw, activeCount + 1)

    expect(store.count).toBe(activeCount)
  })

  it("validates the typed point count", () => {
    const store = new PointStore(8)
    const raw = new Float32Array([1, 2, 3])

    expect(() => store.setRaw(raw, 2)).toThrow(RangeError)
    expect(() => store.setRaw(raw, -1)).toThrow(RangeError)
    expect(() => store.setRaw(raw, 0.5)).toThrow(RangeError)
  })

  it("appendOnly tracks whether the dirty epoch is pure tail appends", () => {
    const store = new PointStore(8)

    store.setPoints([
      { x: 0, y: 0 },
      { x: 1, y: 1 },
    ])
    expect(store.appendOnly).toBe(false)

    // Appending on top of a setPoints epoch keeps the epoch non-append-only.
    store.addPoint({ x: 2, y: 2 })
    expect(store.appendOnly).toBe(false)

    // A fresh epoch started by addPoint is append-only.
    store.clearDirty()
    store.addPoint({ x: 3, y: 3 })
    expect(store.appendOnly).toBe(true)

    store.addPoint({ x: 4, y: 4 })
    expect(store.appendOnly).toBe(true)

    // setPoints resets the flag.
    store.clearDirty()
    store.setPoints([{ x: 9, y: 9 }])
    expect(store.appendOnly).toBe(false)

    store.clear()
    expect(store.appendOnly).toBe(false)
  })

  it("clear resets count and dirty state", () => {
    const store = new PointStore(4)

    store.setPoints([{ x: 1, y: 1 }])
    store.clear()

    expect(store.count).toBe(0)
    expect(store.dirty).toBe(false)
  })

  it("rebases retained decay history and removes sub-threshold points", () => {
    const store = new PointStore(4)

    store.setPoints(
      [
        { x: 1, y: 2, value: 1 },
        { x: 3, y: 4, value: 0.1 },
      ],
      0,
    )
    store.addPoint({ x: 5, y: 6, value: 2 }, 2)

    expect(store.compactDecay(2, 0.5, 0.05)).toBe(1)
    expect(store.count).toBe(2)
    expect(Array.from(store.data.subarray(0, 6))).toEqual([1, 2, 0.25, 5, 6, 2])

    store.compactDecay(3, 0.5, 0)

    expect(Array.from(store.data.subarray(0, 6))).toEqual([
      1, 2, 0.125, 5, 6, 1,
    ])
  })
})
