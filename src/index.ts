export { HeatmapLayer } from "./HeatmapLayer"
export { ColorizeFilter } from "./ColorizeFilter"
export { AdaptiveResolution, RESOLUTION_STEPS } from "./adaptive"
export {
  buildLutData,
  createGradientTexture,
  LUT_SIZE,
  parseColor,
} from "./gradient"
export { PointStore } from "./data/point-store"
export {
  aggregatePoints,
  createAggregationScratch,
  estimateMaxIntensity,
} from "./data/aggregate"
export { DEFAULT_GRADIENT } from "./types"

export type { AdaptiveResolutionOptions } from "./adaptive"
export type { ColorizeFilterOptions } from "./ColorizeFilter"
export type {
  AggregationBounds,
  AggregationScratch,
  IntensityEstimatePrecision,
} from "./data/aggregate"
export type {
  HeatmapAccumulationPrecision,
  HeatmapAggregationMode,
  HeatmapDensityEngine,
  HeatmapGradient,
  HeatmapLayerOptions,
  HeatmapOptimizationMode,
  HeatmapOptimizationProfile,
  HeatmapOptimizationStrategy,
  HeatmapPoint,
  HeatmapPointStorage,
  HeatmapToneMapping,
  HeatmapTrustedRawOptions,
  HeatmapWebgpuDensityMode,
} from "./types"
export type { WebgpuGatherStats } from "./intensity/webgpu/TiledDensityPass"
