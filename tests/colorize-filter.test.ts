import { Matrix, Sprite, Texture } from "pixi.js"
import { describe, expect, it, vi } from "vitest"

import { ColorizeFilter } from "../src/ColorizeFilter"

// GlProgram probes a WebGL context on creation; node has no DOM, so hand
// pixi's BrowserAdapter a canvas stub (getContext → null → mediump fallback).
if (typeof globalThis.document === "undefined") {
  ;(globalThis as { document?: unknown }).document = {
    createElement: () => ({ getContext: () => null }),
  }
}

function makeFilter() {
  const sprite = new Sprite(Texture.WHITE)

  sprite.width = 400
  sprite.height = 300

  const filter = new ColorizeFilter({
    lut: Texture.WHITE,
    intensity: Texture.WHITE,
    sprite,
  })

  return { filter, sprite }
}

/**
 * Regression: the intensity texture must be sampled through a sprite matrix
 * computed at draw time. Sampling with the raw filter-frame coordinate
 * stretches the whole accumulation texture over the *screen-clipped* filter
 * frame, which visibly shifts the heat field whenever the layer extends past
 * the screen (zoomed into a pixi-viewport, panned halfway off-canvas, ...).
 */
describe("ColorizeFilter", () => {
  it("accepts only summed-density mode", () => {
    expect(
      () =>
        new ColorizeFilter({
          lut: Texture.WHITE,
          intensity: Texture.WHITE,
          sprite: new Sprite(Texture.WHITE),
          mode: 1 as never,
        }),
    ).toThrow(/mode.*0/)
  })

  it("owns a uFilterMatrix uniform for frame→intensity mapping", () => {
    const { filter } = makeFilter()
    const uniforms = filter.resources.colorizeUniforms.uniforms

    expect(uniforms.uFilterMatrix).toBeInstanceOf(Matrix)
  })

  it("computes the sprite matrix at draw time, then applies the pass", () => {
    const { filter, sprite } = makeFilter()
    const calls: string[] = []
    const filterManager = {
      calculateSpriteMatrix: vi.fn((matrix: Matrix, target: Sprite) => {
        calls.push("calculateSpriteMatrix")
        expect(target).toBe(sprite)
        expect(matrix).toBe(
          filter.resources.colorizeUniforms.uniforms.uFilterMatrix,
        )
        return matrix
      }),
      applyFilter: vi.fn(() => {
        calls.push("applyFilter")
      }),
    }

    filter.apply(filterManager as never, Texture.WHITE, null as never, true)

    expect(calls).toEqual(["calculateSpriteMatrix", "applyFilter"])
    expect(filterManager.applyFilter).toHaveBeenCalledWith(
      filter,
      Texture.WHITE,
      null,
      true,
    )
  })
})
