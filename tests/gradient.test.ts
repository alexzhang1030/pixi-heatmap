import { describe, expect, it } from "vitest"

import { buildLutData, LUT_SIZE, parseColor } from "../src/gradient"

describe("parseColor", () => {
  it("parses named colors", () => {
    expect(parseColor("red")).toEqual([255, 0, 0, 255])
    expect(parseColor("blue")).toEqual([0, 0, 255, 255])
    expect(parseColor("transparent")).toEqual([0, 0, 0, 0])
  })

  it("parses hex colors", () => {
    expect(parseColor("#ff0000")).toEqual([255, 0, 0, 255])
    expect(parseColor("#f00")).toEqual([255, 0, 0, 255])
    expect(parseColor("#ff000080")).toEqual([255, 0, 0, 128])
    expect(parseColor("#f008")).toEqual([255, 0, 0, 136])
  })

  it("parses rgb/rgba colors", () => {
    expect(parseColor("rgb(255, 0, 0)")).toEqual([255, 0, 0, 255])
    expect(parseColor("rgba(0, 0, 255, 0.5)")).toEqual([0, 0, 255, 128])
    expect(parseColor("rgb(100% 0% 0%)")).toEqual([255, 0, 0, 255])
  })

  it("throws on unknown colors", () => {
    expect(() => parseColor("banana")).toThrow()
  })
})

describe("buildLutData", () => {
  it("interpolates between stops", () => {
    const lut = buildLutData({ 0: "#000000", 1: "#ffffff" })

    expect([lut[0], lut[1], lut[2]]).toEqual([0, 0, 0])
    expect([lut[255 * 4], lut[255 * 4 + 1], lut[255 * 4 + 2]]).toEqual([
      255, 255, 255,
    ])

    const mid = 128 * 4

    expect(lut[mid]!).toBeGreaterThan(120)
    expect(lut[mid]!).toBeLessThan(135)
  })

  it("keeps index 0 fully transparent and ramps alpha with intensity", () => {
    const lut = buildLutData({ 0: "blue", 1: "red" })

    expect(lut[3]).toBe(0)
    expect(lut[255 * 4 + 3]).toBe(255)

    const quarter = Math.round(255 * 0.25) * 4

    expect(lut[quarter + 3]!).toBeGreaterThan(50)
    expect(lut[quarter + 3]!).toBeLessThan(80)
  })

  it("respects stop alpha", () => {
    const lut = buildLutData({ 0: "transparent", 1: "rgba(255, 0, 0, 0.5)" })

    expect(lut[255 * 4 + 3]).toBe(128)
  })

  it("applies minOpacity as a floor for non-zero entries only", () => {
    const lut = buildLutData({ 0: "blue", 1: "red" }, 0.5)
    const floor = Math.round(0.5 * 255)

    expect(lut[3]).toBe(0)
    expect(lut[4 + 3]).toBe(floor)
    expect(lut[255 * 4 + 3]).toBe(255)
  })

  it("handles out-of-order and clamped stops", () => {
    const lut = buildLutData({ 1: "red", 0.25: "blue", 7: "white" })

    // both stops at/above 1 clamp to 1; the first one wins the boundary
    expect([lut[255 * 4], lut[255 * 4 + 1], lut[255 * 4 + 2]]).toEqual([
      255, 0, 0,
    ])

    const quarter = Math.round(255 * 0.25) * 4

    expect([lut[quarter], lut[quarter + 1], lut[quarter + 2]]).toEqual([
      0, 0, 255,
    ])
  })

  it("fills a caller-provided buffer without allocating", () => {
    const out = new Uint8ClampedArray(LUT_SIZE * 4)

    expect(buildLutData({ 0: "black", 1: "white" }, 0, out)).toBe(out)
  })

  it("throws on empty gradients and non-numeric stops", () => {
    expect(() => buildLutData({})).toThrow()
    expect(() => buildLutData({ ["x" as unknown as number]: "red" })).toThrow()
  })
})
