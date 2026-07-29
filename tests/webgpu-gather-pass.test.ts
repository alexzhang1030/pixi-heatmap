import { RendererType } from "pixi.js"
import { describe, expect, it } from "vitest"

import {
  planWebgpuGather,
  WebgpuGatherPass,
} from "../src/intensity/webgpu/TiledDensityPass"

const generousLimits = {
  maxBufferSize: 1_073_741_824,
  maxStorageBufferBindingSize: 1_073_741_824,
  maxComputeWorkgroupsPerDimension: 65_535,
  maxComputeInvocationsPerWorkgroup: 256,
  maxComputeWorkgroupSizeX: 256,
  maxComputeWorkgroupSizeY: 256,
  maxComputeWorkgroupStorageSize: 16_384,
}

class FakeGpuBuffer {
  readonly size: number
  destroyed = false

  constructor(size: number) {
    this.size = size
  }

  destroy(): void {
    this.destroyed = true
  }
}

interface FakeTextureCopySource {
  bytesPerRow: number
  rowsPerImage: number
}

interface FakeTextureCopySize {
  width: number
  height: number
}

function createFakeRenderer(
  validationErrors: Array<{ message: string } | null> = [],
) {
  const dispatches: Array<{
    label: string
    x: number
    y: number
  }> = []
  const copies: Array<{
    bytesPerRow: number
    rowsPerImage: number
    width: number
    height: number
  }> = []
  const clears: Array<{ size: number }> = []
  let submissions = 0
  let pushedErrorScopes = 0
  let poppedErrorScopes = 0
  const limits = { ...generousLimits }
  const device = {
    limits,
    pushErrorScope: () => {
      pushedErrorScopes++
    },
    popErrorScope: async () => {
      poppedErrorScopes++

      return validationErrors.shift() ?? null
    },
    queue: {
      writeBuffer: () => {},
      submit: () => {
        submissions++
      },
    },
    createShaderModule: () => ({}),
    createBindGroupLayout: () => ({}),
    createPipelineLayout: () => ({}),
    createComputePipeline: (descriptor: { label: string }) => ({
      label: descriptor.label,
    }),
    createBuffer: (descriptor: { size: number }) =>
      new FakeGpuBuffer(descriptor.size),
    createBindGroup: () => ({}),
    createCommandEncoder: () => ({
      clearBuffer: (_buffer: FakeGpuBuffer, _offset: number, size: number) => {
        clears.push({ size })
      },
      beginComputePass: ({ label }: { label: string }) => ({
        setPipeline: () => {},
        setBindGroup: () => {},
        dispatchWorkgroups: (x: number, y = 1) => {
          dispatches.push({ label, x, y })
        },
        end: () => {},
      }),
      copyBufferToTexture: (
        source: FakeTextureCopySource,
        _destination: unknown,
        size: FakeTextureCopySize,
      ) => {
        copies.push({
          bytesPerRow: source.bytesPerRow,
          rowsPerImage: source.rowsPerImage,
          width: size.width,
          height: size.height,
        })
      },
      finish: () => ({}),
    }),
  }
  const targetTexture = {}
  const renderer = {
    type: RendererType.WEBGPU,
    gpu: { device },
    texture: {
      getGpuSource: () => targetTexture,
    },
  }

  return {
    renderer,
    device,
    dispatches,
    copies,
    clears,
    get submissions() {
      return submissions
    },
    get pushedErrorScopes() {
      return pushedErrorScopes
    },
    get poppedErrorScopes() {
      return poppedErrorScopes
    },
  }
}

describe("planWebgpuGather", () => {
  it("pads the screen grid and dispatches 32x16 output tiles", () => {
    const result = planWebgpuGather(
      {
        pointCount: 1_000_000,
        width: 721,
        height: 380,
        resolution: 1,
        radius: 8,
        format: "r16float",
      },
      generousLimits,
    )

    expect(result.reason).toBeNull()
    expect(result.plan).toMatchObject({
      targetWidth: 721,
      targetHeight: 380,
      cellSize: 1,
      originX: -8.5,
      originY: -8.5,
      gridWidth: 739,
      gridHeight: 398,
      gridCellCount: 294_122,
      paddingPixels: 9,
      outputBytesPerRow: 1536,
      outputWordsPerRow: 384,
      binWorkgroups: 3907,
      gatherWorkgroupsX: 23,
      gatherWorkgroupsY: 24,
    })
  })

  it("uses one output word per float32 accumulation pixel", () => {
    const result = planWebgpuGather(
      {
        pointCount: 300_000,
        width: 720,
        height: 380,
        resolution: 1,
        radius: 8,
        format: "r32float",
      },
      generousLimits,
    )

    expect(result.plan).toMatchObject({
      outputBytesPerRow: 3072,
      outputWordsPerRow: 768,
      gatherWorkgroupsX: 23,
      gatherWorkgroupsY: 24,
    })
  })

  it("reports device-limit fallback before allocating resources", () => {
    const result = planWebgpuGather(
      {
        pointCount: 1_000_000,
        width: 720,
        height: 380,
        resolution: 1,
        radius: 8,
        format: "r16float",
      },
      {
        ...generousLimits,
        maxStorageBufferBindingSize: 4_000_000,
      },
    )

    expect(result.plan).toBeNull()
    expect(result.reason).toMatch(/storage buffer.*device limits/)
  })

  it("checks bin workgroup dimensions and shared storage", () => {
    const smallWorkgroup = planWebgpuGather(
      {
        pointCount: 300_000,
        width: 720,
        height: 380,
        resolution: 1,
        radius: 8,
        format: "r16float",
      },
      {
        ...generousLimits,
        maxComputeWorkgroupSizeX: 128,
      },
    )
    const smallStorage = planWebgpuGather(
      {
        pointCount: 300_000,
        width: 720,
        height: 380,
        resolution: 1,
        radius: 8,
        format: "r16float",
      },
      {
        ...generousLimits,
        maxComputeWorkgroupStorageSize: 12_288,
      },
    )

    expect(smallWorkgroup.plan).toBeNull()
    expect(smallWorkgroup.reason).toMatch(/workgroup.*device limits/)
    expect(smallStorage.plan).toBeNull()
    expect(smallStorage.reason).toMatch(/workgroup.*device limits/)
  })
})

describe("WebgpuGatherPass", () => {
  it("encodes bin, gather, and aligned texture-copy work in one submission", () => {
    const fake = createFakeRenderer()
    const pass = new WebgpuGatherPass()
    const pointBuffer = new FakeGpuBuffer(1_000_000 * 12)
    const rendered = pass.render({
      renderer: fake.renderer as never,
      target: { source: {} } as never,
      pointBuffer: pointBuffer as never,
      pointCount: 1_000_000,
      width: 720,
      height: 380,
      resolution: 1,
      radius: 8,
      weightScale: 0.5,
      format: "r16float",
    })

    expect(rendered).toBe(true)
    expect(fake.dispatches).toEqual([
      {
        label: "pixi-heatmap-bin-points",
        x: 3907,
        y: 1,
      },
      {
        label: "pixi-heatmap-gather-pixels",
        x: 23,
        y: 24,
      },
    ])
    expect(fake.clears).toEqual([{ size: 293_724 * 4 }])
    expect(fake.copies).toEqual([
      {
        bytesPerRow: 1536,
        rowsPerImage: 380,
        width: 720,
        height: 380,
      },
    ])
    expect(fake.submissions).toBe(1)
    expect(fake.pushedErrorScopes).toBe(2)
    expect(fake.poppedErrorScopes).toBe(2)
    expect(pass.stats).toMatchObject({
      dispatches: 1,
      fallbacks: 0,
      pointCount: 1_000_000,
      pixelCount: 273_600,
      gridCellCount: 293_724,
      cellSize: 1,
      lastFallbackReason: null,
    })

    pass.destroy()
  })

  it("records a scoped validation error and routes the next frame to fallback", async () => {
    const fake = createFakeRenderer([{ message: "pipeline rejected" }])
    const pass = new WebgpuGatherPass()
    const options = {
      renderer: fake.renderer as never,
      target: { source: {} } as never,
      pointBuffer: new FakeGpuBuffer(300_000 * 12) as never,
      pointCount: 300_000,
      width: 720,
      height: 380,
      resolution: 1,
      radius: 8,
      weightScale: 1,
      format: "r16float" as const,
    }

    expect(pass.render(options)).toBe(true)
    await Promise.resolve()
    await Promise.resolve()

    expect(pass.stats.disabledReason).toMatch(
      /pipeline validation failed.*pipeline rejected/,
    )
    expect(pass.render(options)).toBe(false)
    expect(pass.stats.fallbacks).toBe(1)

    pass.destroy()
  })
})
