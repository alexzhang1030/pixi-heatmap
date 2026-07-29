import type { HeatmapOptimizationStrategy } from "./types"

export const AUTO_WIDE_ZOOM_RATIO = 8
export const AUTO_DIRECT_POINT_LIMIT = 160_000
export const AUTO_INTERACTION_SETTLE_MS = 200
export const AUTO_TONE_VISIBLE_TARGET = 0.06
export const AUTO_TONE_MIN_EXPONENT = 0.25
export const AUTO_TONE_SOFT_START_RATIO = 16
export const AUTO_TONE_FULL_STRENGTH_RATIO = 256

export interface AutoOptimizationInput {
  pointCount: number
  minZoom: number | undefined
  maxZoom: number | undefined
  instanceChunkSize: number
}

export interface AutoOptimizationDecision {
  strategy: Exclude<HeatmapOptimizationStrategy, "manual">
  aggregation: boolean
  resolution: number | "adaptive"
}

export function selectAutoOptimization(
  input: AutoOptimizationInput,
): AutoOptimizationDecision {
  const zoomRatio =
    input.minZoom !== undefined && input.maxZoom !== undefined
      ? input.maxZoom / input.minZoom
      : 0
  const wideRangeDirect =
    input.pointCount > 0 &&
    input.pointCount <= AUTO_DIRECT_POINT_LIMIT &&
    input.instanceChunkSize >= AUTO_DIRECT_POINT_LIMIT &&
    zoomRatio >= AUTO_WIDE_ZOOM_RATIO

  if (wideRangeDirect) {
    return {
      strategy: "wide-range-quality",
      aggregation: false,
      resolution: 1,
    }
  }

  return {
    strategy: "adaptive-throughput",
    aggregation: true,
    resolution: "adaptive",
  }
}

export function selectAdaptiveToneMappingExponent(
  peak: number,
  reference: number,
): number {
  if (!(peak > 0) || !(reference > 0) || peak <= reference) return 1

  const ratio = peak / reference

  if (ratio <= AUTO_TONE_SOFT_START_RATIO) return 1

  const targetExponent = Math.max(
    AUTO_TONE_MIN_EXPONENT,
    Math.min(1, Math.log(AUTO_TONE_VISIBLE_TARGET) / Math.log(1 / ratio)),
  )
  const progress = Math.min(
    1,
    Math.max(
      0,
      (Math.log(ratio) - Math.log(AUTO_TONE_SOFT_START_RATIO)) /
        (Math.log(AUTO_TONE_FULL_STRENGTH_RATIO) -
          Math.log(AUTO_TONE_SOFT_START_RATIO)),
    ),
  )
  const eased = progress * progress * (3 - 2 * progress)

  return 1 + (targetExponent - 1) * eased
}
