import { describe, expect, it } from "vitest"

import {
  createHeatmapGradient,
  DEFAULT_HEATMAP_PALETTE,
  isDefaultHeatmapPalette,
  randomHeatmapPalette,
} from "../docs/utils/heatmap-palette"

describe("docs heatmap palette", () => {
  it("maps the default palette to the public default gradient stops", () => {
    expect(createHeatmapGradient(DEFAULT_HEATMAP_PALETTE)).toEqual({
      0: "transparent",
      0.25: "#0000ff",
      0.5: "#00ffff",
      0.75: "#ffff00",
      1: "#ff0000",
    })
    expect(isDefaultHeatmapPalette([...DEFAULT_HEATMAP_PALETTE])).toBe(true)
  })

  it("generates a deterministic four-color sRGB palette", () => {
    const values = [0.125, 0.875]
    const random = () => values.shift() ?? 0
    const palette = randomHeatmapPalette(random)

    expect(palette).toHaveLength(4)
    expect(new Set(palette).size).toBe(4)
    expect(palette.every((color) => /^#[0-9a-f]{6}$/.test(color))).toBe(true)

    const repeatValues = [0.125, 0.875]

    expect(randomHeatmapPalette(() => repeatValues.shift() ?? 0)).toEqual(
      palette,
    )
    expect(isDefaultHeatmapPalette(palette)).toBe(false)
  })
})
