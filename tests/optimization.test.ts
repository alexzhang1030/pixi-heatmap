import { DOMAdapter } from "pixi.js"
import { describe, expect, it } from "vitest"

import { HeatmapLayer } from "../src/HeatmapLayer"
import { selectAutoOptimization } from "../src/optimization"

DOMAdapter.set({
  ...DOMAdapter.get(),
  createCanvas: () => ({ getContext: () => null }),
} as never)

function weightedRawPoints(count: number): Float32Array {
  const points = new Float32Array(count * 3)

  for (let index = 0; index < count; index++) {
    points[index * 3 + 2] = 1
  }

  return points
}

describe("selectAutoOptimization", () => {
  const base = {
    minZoom: 1,
    maxZoom: 40,
    instanceChunkSize: 524_288,
  }

  it("selects one exact full-resolution field for a wide bounded camera", () => {
    expect(
      selectAutoOptimization({
        ...base,
        pointCount: 150_000,
      }),
    ).toEqual({
      strategy: "wide-range-quality",
      aggregation: false,
      resolution: 1,
    })
  })

  it.each([
    {
      label: "narrow camera",
      input: { ...base, maxZoom: 4, pointCount: 150_000 },
    },
    {
      label: "large dataset",
      input: { ...base, pointCount: 160_001 },
    },
    {
      label: "small instance chunks",
      input: { ...base, pointCount: 150_000, instanceChunkSize: 512 },
    },
    {
      label: "unbounded camera",
      input: {
        ...base,
        minZoom: undefined,
        maxZoom: undefined,
        pointCount: 150_000,
      },
    },
  ])("selects adaptive throughput for $label", ({ input }) => {
    expect(selectAutoOptimization(input)).toEqual({
      strategy: "adaptive-throughput",
      aggregation: true,
      resolution: "adaptive",
    })
  })

  it("re-evaluates replacements and retains the decision through appends", () => {
    const layer = new HeatmapLayer({
      width: 100,
      height: 100,
      minZoom: 1,
      maxZoom: 40,
      optimization: "auto",
    })

    layer.setRaw(weightedRawPoints(1))
    expect(layer.optimizationProfile.strategy).toBe("wide-range-quality")

    layer.addPoint({ x: 1, y: 1, value: 1 })
    expect(layer.optimizationProfile.strategy).toBe("wide-range-quality")

    layer.setRaw(weightedRawPoints(160_001))
    expect(layer.optimizationProfile).toMatchObject({
      strategy: "adaptive-throughput",
      aggregation: true,
      resolution: "adaptive",
    })

    layer.destroy()
  })
})
