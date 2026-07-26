import { DOMAdapter } from "pixi.js"
import { describe, expect, it } from "vitest"

import { HeatmapLayer } from "../src/HeatmapLayer"

DOMAdapter.set({
  ...DOMAdapter.get(),
  createCanvas: () => ({ getContext: () => null }),
} as never)

const stubRenderer = {
  gl: {},
  render: () => {},
} as never

interface ShaderProgramRef {
  glProgram: { vertex: string | null } | null
  gpuProgram: { vertex: { source: string } | null } | null
}

function readShader(owner: object): ShaderProgramRef {
  return Reflect.get(owner, "_shader") as ShaderProgramRef
}

function readPrograms(layer: HeatmapLayer) {
  const intensity = Reflect.get(layer, "_intensity") as object
  const decay = Reflect.get(layer, "_decayPass") as object | null

  return {
    intensity: readShader(intensity),
    decay: decay ? readShader(decay) : null,
  }
}

describe("HeatmapLayer lifecycle", () => {
  it("keeps the colorize filter live when resizing its render target", () => {
    const layer = new HeatmapLayer({ width: 100, height: 100 })

    layer.update(stubRenderer)

    expect(() => layer.resize(120, 80)).not.toThrow()
    expect(() => layer.update(stubRenderer)).not.toThrow()

    layer.destroy()
  })

  it("recreates the decay pass after resizing ping-pong targets", () => {
    const layer = new HeatmapLayer({
      width: 100,
      height: 100,
      decay: 0.05,
    })

    layer.update(stubRenderer)
    layer.update(stubRenderer)

    expect(() => layer.resize(120, 80)).not.toThrow()
    expect(() => layer.update(stubRenderer)).not.toThrow()

    layer.destroy()
  })

  it("keeps cached shader programs live when another layer is destroyed", () => {
    const retired = new HeatmapLayer({ width: 100, height: 100, decay: 0.05 })
    const survivor = new HeatmapLayer({ width: 100, height: 100, decay: 0.05 })

    retired.update(stubRenderer)
    retired.update(stubRenderer)
    survivor.update(stubRenderer)
    survivor.update(stubRenderer)

    const retiredPrograms = readPrograms(retired)
    const survivorPrograms = readPrograms(survivor)

    expect(retiredPrograms.intensity.glProgram).toBe(
      survivorPrograms.intensity.glProgram,
    )
    expect(retiredPrograms.intensity.gpuProgram).toBe(
      survivorPrograms.intensity.gpuProgram,
    )
    expect(retiredPrograms.decay?.glProgram).toBe(
      survivorPrograms.decay?.glProgram,
    )
    expect(retiredPrograms.decay?.gpuProgram).toBe(
      survivorPrograms.decay?.gpuProgram,
    )

    retired.destroy()

    expect(survivorPrograms.intensity.glProgram?.vertex).toEqual(
      expect.any(String),
    )
    expect(survivorPrograms.intensity.gpuProgram?.vertex?.source).toEqual(
      expect.any(String),
    )
    expect(survivorPrograms.decay?.glProgram?.vertex).toEqual(
      expect.any(String),
    )
    expect(survivorPrograms.decay?.gpuProgram?.vertex?.source).toEqual(
      expect.any(String),
    )

    survivor.destroy()
  })
})
