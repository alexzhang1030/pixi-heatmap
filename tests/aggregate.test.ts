import { describe, expect, it } from "vitest"

import {
  aggregatePoints,
  createAggregationScratch,
  estimateMaxIntensity,
} from "../src/data/aggregate"

function totalWeight(data: Float32Array, count: number): number {
  let sum = 0

  for (let i = 0; i < count; i++) sum += data[i * 3 + 2]!

  return sum
}

describe("aggregatePoints", () => {
  it("normalizes custom scratch sizes to a power of two", () => {
    const scratch = createAggregationScratch(3)

    expect(scratch.slot.length).toBe(4)
    expect(createAggregationScratch(0).slot.length).toBe(1)

    const input = new Float32Array([0, 0, 1, 1, 0, 1, 3, 0, 1])
    const out = new Float32Array(input.length)

    expect(aggregatePoints(input, 3, 1, out, scratch)).toBe(3)
  })

  it("conserves total weight", () => {
    const scratch = createAggregationScratch()
    const input = new Float32Array(300 * 3)

    for (let i = 0; i < 300; i++) {
      input[i * 3] = Math.sin(i * 12.9898) * 437.585
      input[i * 3 + 1] = Math.cos(i * 78.233) * 231.31
      input[i * 3 + 2] = 0.5 + (i % 7) * 0.25
    }

    const out = new Float32Array(input.length)
    const count = aggregatePoints(input, 300, 8, out, scratch)

    expect(totalWeight(out, count)).toBeCloseTo(totalWeight(input, 300), 4)
  })

  it("merges points in the same cell into the weighted centroid", () => {
    const scratch = createAggregationScratch()
    const input = new Float32Array([1, 1, 1, 3, 1, 3])
    const out = new Float32Array(6)
    const count = aggregatePoints(input, 2, 10, out, scratch)

    expect(count).toBe(1)
    // centroid x = (1*1 + 3*3) / 4 = 2.5
    expect(out[0]).toBeCloseTo(2.5, 5)
    expect(out[1]).toBeCloseTo(1, 5)
    expect(out[2]).toBeCloseTo(4, 5)
  })

  it("keeps points in different cells separate", () => {
    const scratch = createAggregationScratch()
    const input = new Float32Array([1, 1, 1, 100, 100, 2])
    const out = new Float32Array(6)
    const count = aggregatePoints(input, 2, 10, out, scratch)

    expect(count).toBe(2)
  })

  it("handles negative coordinates", () => {
    const scratch = createAggregationScratch()
    const input = new Float32Array([-5, -5, 1, -6, -5, 1, 50, 50, 2])
    const out = new Float32Array(9)
    const count = aggregatePoints(input, 3, 10, out, scratch)

    expect(count).toBe(2)
    expect(totalWeight(out, count)).toBeCloseTo(4, 5)
  })

  it("reuses scratch across calls and grows it", () => {
    const scratch = createAggregationScratch(4)
    const input = new Float32Array(100 * 3)

    for (let i = 0; i < 100; i++) {
      input[i * 3] = i * 100
      input[i * 3 + 1] = -i * 100
      input[i * 3 + 2] = 1
    }

    const out = new Float32Array(input.length)
    const count = aggregatePoints(input, 100, 1, out, scratch)

    expect(count).toBe(100)

    const second = aggregatePoints(input, 100, 1, out, scratch)

    expect(second).toBe(100)
  })
})

describe("estimateMaxIntensity", () => {
  it("sums weights within a radius neighborhood", () => {
    const scratch = createAggregationScratch()
    const input = new Float32Array([0, 0, 2, 5, 5, 3, 500, 500, 1])

    // radius 25: the two nearby points land in one cell (weights 2 + 3)
    expect(estimateMaxIntensity(input, 3, 25, scratch)).toBeCloseTo(5, 5)
  })

  it("weights neighbors by the splat kernel, not raw weight", () => {
    const scratch = createAggregationScratch()
    // radius 20 -> grid cell 10: (0,0) and (10,0) sit in adjacent cells,
    // one kernel-radius/2 apart, where K(0.5) = (1 - 0.25)^2 = 0.5625.
    const input = new Float32Array([0, 0, 1, 10, 0, 2])

    // window over cell(1,0): 2 + 1 * 0.5625; raw sum would be 3
    expect(estimateMaxIntensity(input, 2, 20, scratch)).toBeCloseTo(2.5625, 4)
  })

  it("weights diagonal neighbors with K(sqrt(2)/2) = 0.25", () => {
    const scratch = createAggregationScratch()
    const input = new Float32Array([0, 0, 1, 10, 10, 2])

    // window over cell(1,1): 2 + 1 * 0.25
    expect(estimateMaxIntensity(input, 2, 20, scratch)).toBeCloseTo(2.25, 4)
  })

  it("ignores points at or beyond the kernel support", () => {
    const scratch = createAggregationScratch()
    // two grid cells apart orthogonally == exactly one radius: K(1) = 0
    const input = new Float32Array([0, 0, 1, 20, 0, 2])

    expect(estimateMaxIntensity(input, 2, 20, scratch)).toBeCloseTo(2, 5)
  })

  it("equals the point weight for a lone point", () => {
    const scratch = createAggregationScratch()
    const input = new Float32Array([7, 9, 42])

    expect(estimateMaxIntensity(input, 1, 20, scratch)).toBeCloseTo(42, 5)
  })

  it("returns at least 1 and handles empty input", () => {
    const scratch = createAggregationScratch()

    expect(estimateMaxIntensity(new Float32Array(0), 0, 10, scratch)).toBe(1)
  })
})
