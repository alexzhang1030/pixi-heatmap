import { RendererType } from "pixi.js"
import { describe, expect, it } from "vitest"

import {
  estimateWebgpuGatherPointThreshold,
  WebgpuDensityAccelerator,
} from "../src/intensity/webgpu/DensityAccelerator"

const limits = {
  maxBufferSize: 1_073_741_824,
  maxStorageBufferBindingSize: 1_073_741_824,
  maxComputeWorkgroupsPerDimension: 65_535,
  maxComputeInvocationsPerWorkgroup: 256,
  maxComputeWorkgroupSizeX: 256,
  maxComputeWorkgroupSizeY: 256,
  maxComputeWorkgroupStorageSize: 16_384,
}

const webgpuRenderer = {
  type: RendererType.WEBGPU,
  gpu: { device: { limits } },
  texture: { getGpuSource: () => ({}) },
}

function selection(
  overrides: Partial<Parameters<WebgpuDensityAccelerator["select"]>[0]> = {},
) {
  return {
    renderer: webgpuRenderer as never,
    requested: "auto" as const,
    format: "r16float" as const,
    aggregation: false,
    decay: 0,
    pointCount: 1_000_000,
    pointChunkSize: 1_048_576,
    width: 720,
    height: 380,
    resolution: 1,
    radius: 8,
    costRadius: 8,
    ...overrides,
  }
}

describe("WebgpuDensityAccelerator", () => {
  it("scales its crossover with texture size and kernel work", () => {
    expect(estimateWebgpuGatherPointThreshold(640, 320, 1, 8)).toBe(250_000)
    expect(estimateWebgpuGatherPointThreshold(720, 380, 1, 8)).toBe(329_460)
    expect(estimateWebgpuGatherPointThreshold(720, 380, 1, 1.5)).toBe(
      Number.POSITIVE_INFINITY,
    )
  })

  it("selects tiled gather for a compatible high-cardinality field", () => {
    const accelerator = new WebgpuDensityAccelerator()

    expect(accelerator.select(selection())).toBe("gather")
    expect(accelerator.select(selection({ pointCount: 329_459 }))).toBe(
      "raster",
    )

    accelerator.destroy()
  })

  it("keeps shared raster semantics for aggregation, decay, and wide kernels", () => {
    const accelerator = new WebgpuDensityAccelerator()

    expect(accelerator.select(selection({ aggregation: true }))).toBe("raster")
    expect(accelerator.select(selection({ decay: 0.01 }))).toBe("raster")
    expect(accelerator.select(selection({ radius: 20 }))).toBe("raster")

    accelerator.destroy()
  })

  it("honors the explicit raster policy", () => {
    const accelerator = new WebgpuDensityAccelerator()

    expect(accelerator.select(selection({ requested: "raster" }))).toBe(
      "raster",
    )

    accelerator.destroy()
  })

  it("routes WebGL through the raster engine", () => {
    const accelerator = new WebgpuDensityAccelerator()

    expect(
      accelerator.select(
        selection({
          renderer: { type: RendererType.WEBGL } as never,
          requested: "gather",
        }),
      ),
    ).toBe("raster")

    accelerator.destroy()
  })
})
