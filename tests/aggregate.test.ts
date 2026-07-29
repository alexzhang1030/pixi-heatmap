import { describe, expect, it } from "vitest"

import {
  accumulationWeightScale,
  aggregatePoints,
  aggregatePointsContinuous,
  createAggregationScratch,
  estimateMaxIntensity,
  estimateRenderedMaxIntensity,
} from "../src/data/aggregate"

import type { AggregationStats } from "../src/data/aggregate"

function totalWeight(data: Float32Array, count: number): number {
  let sum = 0

  for (let i = 0; i < count; i++) sum += data[i * 3 + 2]!

  return sum
}

function densityAt(
  data: Float32Array,
  count: number,
  x: number,
  y: number,
  radius: number,
): number {
  let density = 0

  for (let index = 0; index < count; index++) {
    const offset = index * 3
    const distanceX = (x - data[offset]!) / radius
    const distanceY = (y - data[offset + 1]!) / radius
    const kernel = Math.max(
      0,
      1 - distanceX * distanceX - distanceY * distanceY,
    )

    density += kernel * kernel * data[offset + 2]!
  }

  return density
}

describe("aggregatePoints", () => {
  it("keeps the rendered density continuous across a cell boundary", () => {
    const repeats = 100
    const input = new Float32Array(repeats * 2 * 3)

    for (let index = 0; index < repeats; index++) {
      input.set([1.8, 4, 1, 9, 4, 1], index * 6)
    }
    const before = new Float32Array(input.length)
    const after = new Float32Array(input.length)
    const beforeCount = aggregatePointsContinuous(
      input,
      repeats * 2,
      9.00009,
      before,
      createAggregationScratch(),
      { width: 20, height: 10 },
    )
    const afterCount = aggregatePointsContinuous(
      input,
      repeats * 2,
      9,
      after,
      createAggregationScratch(),
      { width: 20, height: 10 },
    )
    let maxDensityDelta = 0

    for (let x = 0; x <= 20; x += 0.25) {
      maxDensityDelta = Math.max(
        maxDensityDelta,
        Math.abs(
          densityAt(before, beforeCount, x, 4, 36) -
            densityAt(after, afterCount, x, 4, 36),
        ),
      )
    }

    expect(totalWeight(before, beforeCount)).toBeCloseTo(repeats * 2, 3)
    expect(totalWeight(after, afterCount)).toBeCloseTo(repeats * 2, 3)
    expect(beforeCount).toBeLessThan(repeats * 2)
    expect(afterCount).toBeLessThan(repeats * 2)
    expect(maxDensityDelta).toBeLessThan(0.01)
  })

  it("retains raw points when continuous grid nodes stop compressing", () => {
    const input = new Float32Array([
      1.8, 4, 1, 9, 4, 1, 1.8, 4, 1, 9, 4, 1, 1.8, 4, 1, 9, 4, 1,
    ])
    const out = new Float32Array(input.length * 2)
    const count = aggregatePointsContinuous(
      input,
      6,
      9,
      out,
      createAggregationScratch(),
      { width: 20, height: 10 },
    )

    expect(count).toBe(6)
    expect(Array.from(out.subarray(0, count * 3))).toEqual(Array.from(input))
  })

  it("retains grid compression for clustered points in broad bounds", () => {
    const count = 100
    const input = new Float32Array(count * 3)

    for (let index = 0; index < count; index++) {
      input.set([50, 50, 1], index * 3)
    }
    const out = new Float32Array(input.length * 2)
    const outCount = aggregatePointsContinuous(
      input,
      count,
      10,
      out,
      createAggregationScratch(),
      { width: 100, height: 100 },
    )

    expect(outCount).toBe(4)
    expect(totalWeight(out, outCount)).toBeCloseTo(count, 4)
  })

  it("conserves weight while continuous aggregation blends into raw points", () => {
    const count = 100
    const input = new Float32Array(count * 3)

    for (let index = 0; index < count; index++) {
      input.set(
        [(index % 10) * 6.5 + 3, Math.floor(index / 10) * 6.5 + 3, 1],
        index * 3,
      )
    }
    const out = new Float32Array(input.length * 2)
    const outCount = aggregatePointsContinuous(
      input,
      count,
      9,
      out,
      createAggregationScratch(),
      { width: 69.5, height: 69.5 },
    )

    expect(outCount).toBeGreaterThan(count)
    expect(outCount).toBeLessThanOrEqual(count * 2)
    expect(totalWeight(out, outCount)).toBeCloseTo(count, 4)
  })

  it("drops a negligible raw blend component before it adds N instances", () => {
    const count = 100
    const input = new Float32Array(count * 3)

    for (let index = 0; index < count; index++) {
      const node = index < 76 ? index : 0

      input.set([(node + 0.5) * 10, 5, 1], index * 3)
    }
    const out = new Float32Array(input.length * 2)
    const stats = {} as AggregationStats
    const outCount = aggregatePointsContinuous(
      input,
      count,
      10,
      out,
      createAggregationScratch(),
      { width: 760, height: 10 },
      stats,
    )

    expect(stats.gridNodeCount).toBe(76)
    expect(stats.rawMix).toBe(0)
    expect(stats.effectiveStrategy).toBe("grid")
    expect(outCount).toBe(76)
    expect(totalWeight(out, outCount)).toBeCloseTo(count, 4)
  })

  it("uses sparse grid nodes when dense bounds reject an outlier", () => {
    const count = 101
    const input = new Float32Array(count * 3)

    for (let index = 0; index < count - 1; index++) {
      input.set([50, 50, 1], index * 3)
    }
    input.set([1_000, 1_000, 1], (count - 1) * 3)

    const out = new Float32Array(input.length * 2)
    const stats = {} as AggregationStats
    const outCount = aggregatePointsContinuous(
      input,
      count,
      10,
      out,
      createAggregationScratch(),
      { width: 100, height: 100 },
      stats,
    )

    expect(stats.effectiveStrategy).toBe("grid")
    expect(stats.gridNodeCount).toBe(8)
    expect(outCount).toBe(8)
    expect(totalWeight(out, outCount)).toBeCloseTo(count, 4)
  })

  it("keeps the count-threshold blend raw while its grid component is negligible", () => {
    const count = 100
    const input = new Float32Array(count * 3)

    for (let index = 0; index < count; index++) {
      input.set([10, 10, 1], index * 3)
    }
    const out = new Float32Array(input.length * 2)
    const stats = {} as AggregationStats
    const outCount = aggregatePointsContinuous(
      input,
      count,
      10,
      out,
      createAggregationScratch(),
      { width: 100, height: 100 },
      stats,
      0.999,
    )

    expect(stats.effectiveStrategy).toBe("raw")
    expect(stats.gridMix).toBe(0)
    expect(outCount).toBe(count)
    expect(Array.from(out.subarray(0, count * 3))).toEqual(Array.from(input))
  })

  it("supports in-place continuous grid and raw blending", () => {
    const count = 100
    const source = new Float32Array(count * 3)

    for (let index = 0; index < count; index++) {
      source.set(
        [(index % 10) * 6.5 + 3, Math.floor(index / 10) * 6.5 + 3, 1],
        index * 3,
      )
    }

    const expected = new Float32Array(source.length * 2)
    const expectedCount = aggregatePointsContinuous(
      source,
      count,
      10,
      expected,
      createAggregationScratch(),
      { width: 69.5, height: 69.5 },
    )
    const inPlace = new Float32Array(source.length * 2)

    inPlace.set(source)

    const actualCount = aggregatePointsContinuous(
      inPlace.subarray(0, source.length),
      count,
      10,
      inPlace,
      createAggregationScratch(),
      { width: 69.5, height: 69.5 },
    )

    expect(actualCount).toBe(expectedCount)
    expect(Array.from(inPlace.subarray(0, actualCount * 3))).toEqual(
      Array.from(expected.subarray(0, expectedCount * 3)),
    )
  })

  it("normalizes custom scratch sizes to a power of two", () => {
    const scratch = createAggregationScratch(3)

    expect(scratch.slot.length).toBe(4)
    expect(createAggregationScratch(0).slot.length).toBe(1)

    const input = new Float32Array([0, 0, 1, 1, 0, 1, 3, 0, 1])
    const out = new Float32Array(input.length)

    expect(aggregatePoints(input, 3, 1, out, scratch)).toBe(3)
  })

  it("matches the hash result exactly on a bounded dense grid", () => {
    const count = 10_000
    const input = new Float32Array(count * 3)

    for (let i = 0; i < count; i++) {
      input[i * 3] = (i * 37) % 1600
      input[i * 3 + 1] = (i * 53) % 1000
      input[i * 3 + 2] = (i % 7) + 1
    }

    const hashOut = new Float32Array(input.length)
    const denseOut = new Float32Array(input.length)
    const hashScratch = createAggregationScratch()
    const denseScratch = createAggregationScratch()
    const hashCount = aggregatePoints(input, count, 6, hashOut, hashScratch)
    const denseCount = aggregatePoints(
      input,
      count,
      6,
      denseOut,
      denseScratch,
      { width: 1600, height: 1000 },
    )

    expect(denseCount).toBe(hashCount)
    expect(Array.from(denseOut.subarray(0, denseCount * 3))).toEqual(
      Array.from(hashOut.subarray(0, hashCount * 3)),
    )
    expect(denseScratch.denseSlot.length).toBeGreaterThan(40_000)
    expect(denseScratch.slot.length).toBe(4096)
  })

  it("falls back to the hash path when a point lies outside the bounds", () => {
    const input = new Float32Array([2, 3, 1, 5, 6, 2, -1, 7, 3, 20, 10, 4])
    const expected = new Float32Array(input.length)
    const actual = new Float32Array(input.length)
    const expectedCount = aggregatePoints(
      input,
      4,
      4,
      expected,
      createAggregationScratch(),
    )
    const actualCount = aggregatePoints(
      input,
      4,
      4,
      actual,
      createAggregationScratch(),
      { width: 20, height: 10 },
    )

    expect(actualCount).toBe(expectedCount)
    expect(Array.from(actual.subarray(0, actualCount * 3))).toEqual(
      Array.from(expected.subarray(0, expectedCount * 3)),
    )
  })

  it("supports in-place centroid fallback for out-of-bounds points", () => {
    const source = new Float32Array([2, 3, 1, 5, 6, 2, -1, 7, 3, 20, 10, 4])
    const expected = new Float32Array(source.length)
    const expectedCount = aggregatePoints(
      source,
      4,
      4,
      expected,
      createAggregationScratch(),
    )
    const inPlace = new Float32Array(source)
    const actualCount = aggregatePoints(
      inPlace,
      4,
      4,
      inPlace,
      createAggregationScratch(),
      { width: 20, height: 10 },
    )

    expect(actualCount).toBe(expectedCount)
    expect(Array.from(inPlace.subarray(0, actualCount * 3))).toEqual(
      Array.from(expected.subarray(0, expectedCount * 3)),
    )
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

  it("merges identical cells beyond the signed Int32 coordinate range", () => {
    const scratch = createAggregationScratch()
    const coordinate = 2 ** 31 + 100
    const input = new Float32Array([
      coordinate,
      coordinate,
      1,
      coordinate,
      coordinate,
      2,
    ])
    const out = new Float32Array(input.length)
    const count = aggregatePoints(input, 2, 1, out, scratch)

    expect(count).toBe(1)
    expect(out[2]).toBe(3)
  })

  it("ignores zero-weight records in continuous output and compression", () => {
    const activeCount = 100
    const active = new Float32Array(activeCount * 3)

    for (let index = 0; index < activeCount; index++) {
      active.set([50, 50, 1], index * 3)
    }
    const withZero = new Float32Array((activeCount + 1) * 3)

    withZero.set(active)
    withZero.set([90, 90, 0], active.length)

    const expected = new Float32Array(active.length * 2)
    const actual = new Float32Array(withZero.length * 2)
    const expectedCount = aggregatePointsContinuous(
      active,
      activeCount,
      10,
      expected,
      createAggregationScratch(),
      { width: 100, height: 100 },
    )
    const actualCount = aggregatePointsContinuous(
      withZero,
      activeCount + 1,
      10,
      actual,
      createAggregationScratch(),
      { width: 100, height: 100 },
    )

    expect(actualCount).toBe(expectedCount)
    expect(Array.from(actual.subarray(0, actualCount * 3))).toEqual(
      Array.from(expected.subarray(0, expectedCount * 3)),
    )
  })

  it("rejects continuous outputs that exceed Float32 storage", () => {
    const count = 100
    const input = new Float32Array(count * 3)
    const out = new Float32Array(count * 6)

    for (let index = 0; index < count; index++) {
      input.set([1, 1, 1], index * 3)
    }

    expect(() =>
      aggregatePointsContinuous(
        input,
        count,
        1e100,
        out,
        createAggregationScratch(),
      ),
    ).toThrow("continuous x exceeds Float32 range")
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

  it("resets generation stamps before the signed-int wrap", () => {
    const scratch = createAggregationScratch()
    const input = new Float32Array([1, 1, 2, 2, 2, 3])
    const out = new Float32Array(input.length)

    scratch.generation = 0x7fffffff

    expect(aggregatePoints(input, 2, 10, out, scratch)).toBe(1)
    expect(out[2]).toBe(5)
    expect(scratch.generation).toBe(1)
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
    const input = new Float32Array([0, 0, 1, 10, 0, 2])

    // The continuous shader-kernel mode sits at x≈6.89 and evaluates to
    // 2.681172885; summing the raw weights would produce 3.
    expect(estimateMaxIntensity(input, 2, 20, scratch)).toBeCloseTo(
      2.681172885,
      7,
    )
  })

  it("finds the refined shader-kernel peak between diagonal neighbors", () => {
    const scratch = createAggregationScratch()
    const input = new Float32Array([0, 0, 1, 10, 10, 2])

    expect(estimateMaxIntensity(input, 2, 20, scratch)).toBeCloseTo(
      2.395068892,
      7,
    )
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

  it("returns the default domain for empty input", () => {
    const scratch = createAggregationScratch()

    expect(estimateMaxIntensity(new Float32Array(0), 0, 10, scratch)).toBe(1)
  })

  it("matches the effective float16 peak after dense fractional additions", () => {
    const count = 4096
    const input = new Float32Array(count * 3)
    const ringRadius = 10 * Math.sqrt(1 - Math.sqrt(0.75))

    for (let index = 0; index < count; index++) {
      const angle = (index / count) * Math.PI * 2

      input[index * 3] = 50 + Math.cos(angle) * ringRadius
      input[index * 3 + 1] = 50 + Math.sin(angle) * ringRadius
      input[index * 3 + 2] = 1
    }

    const mathematical = estimateMaxIntensity(
      input,
      count,
      10,
      createAggregationScratch(),
    )
    const float16 = estimateMaxIntensity(
      input,
      count,
      10,
      createAggregationScratch(),
      undefined,
      "float16",
    )
    const float32 = estimateRenderedMaxIntensity(
      input,
      count,
      10,
      createAggregationScratch(),
      undefined,
      "rgba32float",
    )

    expect(mathematical).toBeGreaterThan(3000)
    expect(float16).toBe(1024)
    expect(float32).toBeCloseTo(mathematical, 5)
    expect(
      accumulationWeightScale("rgba32float", count, 1, mathematical),
    ).toBe(1)
  })

  it("keeps a legal high-weight float16 peak finite through accumulation scaling", () => {
    const input = new Float32Array([10, 10, 70_000])
    const scale = accumulationWeightScale("rgba16float", 70_000, 70_000, 70_000)
    const peak = estimateRenderedMaxIntensity(
      input,
      1,
      20,
      createAggregationScratch(),
      undefined,
      "rgba16float",
    )

    expect(scale).toBe(0.25)
    expect(Number.isFinite(peak)).toBe(true)
    expect(peak).toBeGreaterThan(69_000)
  })

  it("models visible accumulation for repeated rgba8 contributions", () => {
    const count = 1_000
    const input = new Float32Array(count * 3)

    for (let index = 0; index < count; index++) {
      input[index * 3] = 10
      input[index * 3 + 1] = 10
      input[index * 3 + 2] = 1
    }

    const scale = accumulationWeightScale("rgba8unorm", count, 1, count)
    const peak = estimateRenderedMaxIntensity(
      input,
      count,
      20,
      createAggregationScratch(),
      undefined,
      "rgba8unorm",
    )

    expect(scale).toBeGreaterThan(1 / 255)
    expect(peak).toBeGreaterThan(250)
  })

  it("matches the hash peak estimate exactly on a bounded grid", () => {
    const count = 12_000
    const input = new Float32Array(count * 3)

    for (let i = 0; i < count; i++) {
      input[i * 3] = (i * 31) % 1600
      input[i * 3 + 1] = (i * 43) % 1000
      input[i * 3 + 2] = (i % 5) + 0.5
    }

    const expected = estimateMaxIntensity(
      input,
      count,
      24,
      createAggregationScratch(),
    )
    const scratch = createAggregationScratch()
    const actual = estimateMaxIntensity(input, count, 24, scratch, {
      width: 1600,
      height: 1000,
    })

    expect(actual).toBe(expected)
    expect(scratch.denseSlot.length).toBeGreaterThan(40_000)
    expect(scratch.slot.length).toBeGreaterThanOrEqual(4096)
  })
})
