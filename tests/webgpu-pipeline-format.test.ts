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

  it.each([
    ["8.20.0", new Map()],
    ["8.23.0", null],
  ])("does not patch native format support in PixiJS %s", (version, cache) => {
    const pipeline = { _pipeCache: cache, _updatePipeHash: vi.fn() }
    const state = { getColorTargets: vi.fn() }
    const adaptor = { _renderer: { pipeline, state }, startRenderPass: vi.fn() }
    const renderer = {
      name: "webgpu",
      pipeline,
      state,
      renderTarget: { adaptor },
    }
    const { _updatePipeHash } = pipeline
    const { getColorTargets } = state
    const { startRenderPass } = adaptor

    ensureWebgpuPipelineFormats(renderer as never, version)
    ensureWebgpuPipelineFormats(renderer as never, version)

    expect(pipeline._pipeCache).toBe(cache)
    expect(pipeline._updatePipeHash).toBe(_updatePipeHash)
    expect(state.getColorTargets).toBe(getColorTargets)
    expect(adaptor.startRenderPass).toBe(startRenderPass)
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

    ensureWebgpuPipelineFormats(renderer as never, "8.19.0")
    ensureWebgpuPipelineFormats(renderer as never, "8.19.0")

    expect(
      adaptor.startRenderPass({ colorTextures: [{ format: "r16float" }] }),
    ).toBe("pass")
    expect(state.getColorTargets({}, 1)).toEqual([{ format: "r16float" }])

    pipeline._updatePipeHash()

    expect(startRenderPass).toHaveBeenCalledTimes(1)
    expect(getColorTargets).toHaveBeenCalledTimes(1)
    expect(updatePipeHash).toHaveBeenCalledTimes(1)
    expect(pipeline._pipeCache).toEqual({})
  })
})
