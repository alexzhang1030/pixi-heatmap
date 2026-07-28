import { describe, expect, it, vi } from "vitest"

import { ensureWebgpuPipelineFormats } from "../src/webgpu-pipeline-format"

describe("ensureWebgpuPipelineFormats", () => {
  it("leaves WebGL renderers unchanged", () => {
    expect(() =>
      ensureWebgpuPipelineFormats({ name: "webgl" } as never),
    ).not.toThrow()
  })

  it("reports an incompatible WebGPU renderer shape", () => {
    expect(() =>
      ensureWebgpuPipelineFormats({ name: "webgpu" } as never),
    ).toThrow(/unsupported PixiJS WebGPU renderer internals/)
  })

  it("patches target formats and pipeline caches once", () => {
    const updatePipeHash = vi.fn()
    const getColorTargets = vi.fn((_state: unknown, _count: number) => [
      { format: "bgra8unorm" },
    ])
    const startRenderPass = vi.fn((_target: unknown) => "pass")
    const pipeline = {
      _pipeCache: {},
      _updatePipeHash: updatePipeHash,
    }
    const state = {
      getColorTargets,
    }
    const adaptor = {
      _renderer: { pipeline, state },
      startRenderPass,
    }
    const renderer = {
      name: "webgpu",
      pipeline,
      state,
      renderTarget: { adaptor },
    }

    ensureWebgpuPipelineFormats(renderer as never)
    ensureWebgpuPipelineFormats(renderer as never)

    expect(
      adaptor.startRenderPass({ colorTextures: [{ format: "rgba16float" }] }),
    ).toBe("pass")
    expect(state.getColorTargets({}, 1)).toEqual([{ format: "rgba16float" }])

    pipeline._updatePipeHash()

    expect(startRenderPass).toHaveBeenCalledTimes(1)
    expect(getColorTargets).toHaveBeenCalledTimes(1)
    expect(updatePipeHash).toHaveBeenCalledTimes(1)
    expect(pipeline._pipeCache).toEqual({})
  })
})
