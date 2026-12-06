const WEAK_POINT_COUNT = 63
const MIN_VISIBLE_FRACTION = 0.9
const MIN_HOTSPOT_ALPHA = 200

export function assertDynamicRange({ backend, linear, adaptive }) {
  for (const [mode, sample] of Object.entries({ linear, adaptive })) {
    const label = `${backend} ${mode}`
    if (
      sample.weakPointCount !== WEAK_POINT_COUNT ||
      sample.pointCount !== WEAK_POINT_COUNT + 1
    ) {
      throw new Error(`${label}: dynamic-range fixture is incomplete`)
    }
    if (sample.background.maxAlpha > 1) {
      throw new Error(`${label}: expected transparent background`)
    }
    const [red, green, blue] = sample.hotspot.strongest
    if (
      red <= Math.max(green, blue) ||
      sample.hotspot.maxAlpha < MIN_HOTSPOT_ALPHA
    ) {
      throw new Error(`${label}: dynamic range lost the hotspot endpoint`)
    }
  }

  if (adaptive.visibleWeakPoints < WEAK_POINT_COUNT * MIN_VISIBLE_FRACTION) {
    throw new Error(`${backend}: adaptive tone mapping hid weak data`)
  }
  if (
    linear.visibleWeakPoints >
    WEAK_POINT_COUNT * (1 - MIN_VISIBLE_FRACTION)
  ) {
    throw new Error(
      `${backend}: linear tone mapping unexpectedly lifted weak data`,
    )
  }
}
