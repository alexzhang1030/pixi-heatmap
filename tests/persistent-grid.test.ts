import { describe, expect, it } from "vitest"

import { PersistentGridAccumulator } from "../src/data/persistent-grid"

function readNodes(
  accumulator: PersistentGridAccumulator,
): [number, number, number][] {
  const nodes: [number, number, number][] = []

  for (let index = 0; index < accumulator.count; index++) {
    const offset = index * 3

    nodes.push([
      accumulator.data[offset]!,
      accumulator.data[offset + 1]!,
      accumulator.data[offset + 2]!,
    ])
  }

  return nodes
}

describe("PersistentGridAccumulator", () => {
  it("produces the same settled field across batch partitions", () => {
    const points = new Float32Array([
      1, 1, 2,
      2.5, 3, 1,
      7, 5.5, 4,
      9, 9, 0.5,
      4, 8, 3,
    ])
    const oneBatch = new PersistentGridAccumulator({
      width: 10,
      height: 10,
      cellSize: 2,
    })
    const threeBatches = new PersistentGridAccumulator({
      width: 10,
      height: 10,
      cellSize: 2,
    })

    oneBatch.addRaw(points)
    threeBatches.addRaw(points.subarray(0, 6))
    threeBatches.addRaw(points.subarray(6, 12))
    threeBatches.addRaw(points.subarray(12))

    expect(readNodes(threeBatches)).toEqual(readNodes(oneBatch))
    expect(threeBatches.totalWeight).toBe(oneBatch.totalWeight)
    expect(threeBatches.pointCount).toBe(5)
  })

  it("emits one additive delta for all input since the previous flush", () => {
    const accumulator = new PersistentGridAccumulator({
      width: 10,
      height: 10,
      cellSize: 2,
    })

    accumulator.addRaw(new Float32Array([2, 2, 2]))
    accumulator.addRaw(new Float32Array([2, 2, 3]))

    const delta = accumulator.flushDelta()
    let deltaWeight = 0

    for (let index = 0; index < delta.count; index++) {
      deltaWeight += delta.data[index * 3 + 2]!
    }

    expect(deltaWeight).toBeCloseTo(5)
    expect(delta.dirtyMin).toBeGreaterThanOrEqual(0)
    expect(delta.dirtyMax).toBeLessThan(accumulator.count)
    expect(accumulator.flushDelta().count).toBe(0)
  })

  it("accepts object batches and tracks in-bounds positive records", () => {
    const accumulator = new PersistentGridAccumulator({
      width: 10,
      height: 10,
      cellSize: 2,
    })

    accumulator.addPoints([
      { x: 2, y: 2, value: 3 },
      { x: 20, y: 2, value: 4 },
      { x: 4, y: 4, value: 0 },
    ])

    expect(accumulator.pointCount).toBe(1)
    expect(accumulator.totalWeight).toBe(3)
    expect(accumulator.count).toBeGreaterThan(0)
  })

  it("bounds retained memory by the grid while point count keeps growing", () => {
    const accumulator = new PersistentGridAccumulator({
      width: 64,
      height: 32,
      cellSize: 2,
    })
    const batch = new Float32Array(10_000 * 3)

    for (let index = 0; index < 10_000; index++) {
      const offset = index * 3

      batch[offset] = index % 64
      batch[offset + 1] = (index * 7) % 32
      batch[offset + 2] = 1
    }
    for (let batchIndex = 0; batchIndex < 100; batchIndex++) {
      accumulator.addRaw(batch)
      accumulator.flushDelta()
    }

    expect(accumulator.pointCount).toBe(1_000_000)
    expect(accumulator.count).toBeLessThanOrEqual(accumulator.capacity)
    expect(accumulator.data.length).toBe(accumulator.capacity * 3)
  })

  it("preserves 100B of total mass in the bounded field", () => {
    const accumulator = new PersistentGridAccumulator({
      width: 8,
      height: 8,
      cellSize: 2,
    })
    const points = new Float32Array(1_000 * 3)

    for (let index = 0; index < 1_000; index++) {
      const offset = index * 3

      points[offset] = 4
      points[offset + 1] = 4
      points[offset + 2] = 100_000_000
    }
    accumulator.addRaw(points)

    const representedWeight = readNodes(accumulator).reduce(
      (total, node) => total + node[2],
      0,
    )

    expect(accumulator.totalWeight).toBe(100_000_000_000)
    expect(representedWeight).toBeCloseTo(100_000_000_000, -5)
  })

  it("keeps a batch atomic when validation fails", () => {
    const accumulator = new PersistentGridAccumulator({
      width: 10,
      height: 10,
      cellSize: 2,
    })

    accumulator.addRaw(new Float32Array([1, 1, 1]))

    expect(() =>
      accumulator.addRaw(
        new Float32Array([2, 2, 1, Number.NaN, 4, 1]),
      ),
    ).toThrow(RangeError)
    expect(accumulator.pointCount).toBe(1)
    expect(accumulator.totalWeight).toBe(1)
  })
})
