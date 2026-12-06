import { describe, expect, it } from "vitest"

const moduleUrl = new URL("../scripts/lib/dynamic-range.mjs", import.meta.url)
  .href
const { assertDynamicRange } = await import(/* @vite-ignore */ moduleUrl)

function report(backend: string) {
  const sample = {
    pointCount: 64,
    weakPointCount: 63,
    hotspot: { maxAlpha: 245, strongest: [214, 27, 29, 245] },
    background: { maxAlpha: 1 },
  }
  return {
    backend,
    linear: { ...structuredClone(sample), visibleWeakPoints: 1 },
    adaptive: { ...structuredClone(sample), visibleWeakPoints: 60 },
  }
}

describe("dynamic-range backend contract", () => {
  it.each(["webgl", "webgpu"])(
    "allows ordinary channel differences on %s",
    (backend) => {
      expect(() => assertDynamicRange(report(backend))).not.toThrow()
    },
  )

  it("rejects an incomplete fixture", () => {
    const result = report("webgpu")
    result.adaptive.pointCount--
    expect(() => assertDynamicRange(result)).toThrow(/fixture is incomplete/)
  })

  it("rejects opaque background or a lost hotspot", () => {
    const result = report("webgpu")
    result.linear.background.maxAlpha = 3
    expect(() => assertDynamicRange(result)).toThrow(/transparent background/)
    result.linear.background.maxAlpha = 0
    result.adaptive.hotspot.strongest = [25, 28, 215, 245]
    expect(() => assertDynamicRange(result)).toThrow(/hotspot endpoint/)
  })

  it("rejects tone modes that no longer distinguish weak points", () => {
    const result = report("webgl")
    result.adaptive.visibleWeakPoints = 0
    expect(() => assertDynamicRange(result)).toThrow(/hid weak data/)
    result.adaptive.visibleWeakPoints = 63
    result.linear.visibleWeakPoints = 63
    expect(() => assertDynamicRange(result)).toThrow(
      /unexpectedly lifted weak data/,
    )
  })
})
