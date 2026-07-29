export interface HeatmapPoint {
  /** Finite layer-local x coordinate. */
  x: number
  /** Finite layer-local y coordinate. */
  y: number
  /** Finite, non-negative contribution. Default 1. */
  value?: number
}

export type HeatmapGradient = Record<number, string>

export type HeatmapAggregationMode = "sum"

export type HeatmapAccumulationPrecision = "balanced" | "high"

export type HeatmapOptimizationMode = "manual" | "auto"

export type HeatmapOptimizationStrategy = "manual" | "wide-range-quality" | "adaptive-throughput"

export type HeatmapToneMapping = "linear" | "adaptive"

export type HeatmapPointStorage = "retained" | "aggregate"

export type HeatmapWebgpuDensityMode = "auto" | "raster" | "gather"

export type HeatmapDensityEngine = "raster" | "gather"

/**
 * Precomputed positive-weight statistics for `setRawTrusted()`.
 *
 * The values describe the first `count` interleaved triples. Supplying them
 * lets the layer adopt a streaming snapshot with O(1) ingestion work.
 */
export interface HeatmapTrustedRawOptions {
  /** Number of complete `(x, y, weight)` triples to adopt. */
  count: number
  /** Sum of every strictly positive weight. */
  totalWeight: number
  /** Smallest strictly positive weight, or 0 when count is 0. */
  minWeight: number
  /** Largest strictly positive weight, or 0 when count is 0. */
  maxWeight: number
  /** Geometric mean of the positive weights, or 0 when count is 0. */
  geometricMeanWeight: number
}

export type HeatmapOptimizationProfile = Readonly<{
  mode: HeatmapOptimizationMode
  strategy: HeatmapOptimizationStrategy
  accumulationPrecision: HeatmapAccumulationPrecision
  maxIntensity: number | "auto"
  toneMapping: HeatmapToneMapping
  toneMappingExponent: number
  aggregation: boolean
  resolution: number | "adaptive"
  worker: boolean | "auto"
  pointStorage: HeatmapPointStorage
  webgpuDensity: HeatmapWebgpuDensityMode
}>

export interface HeatmapLayerOptions {
  width: number
  height: number
  /**
   * Coordinates quality and throughput heuristics. 'manual' retains the
   * existing option defaults. 'auto' supplies quality-oriented defaults and
   * selects a stable rendering profile from the camera range and dataset.
   * Explicit options remain authoritative. Default 'manual'.
   */
  optimization?: HeatmapOptimizationMode
  /** Splat kernel radius in px (layer-local units). Default 25. */
  radius?: number
  /**
   * Lower bound for the effective zoom used by kernel compensation and
   * radius-derived aggregation. The viewport can continue scaling past it.
   */
  minZoom?: number
  /**
   * Upper bound for the effective zoom used by kernel compensation and
   * radius-derived aggregation. The viewport can continue scaling past it.
   */
  maxZoom?: number
  /**
   * Color stops mapped to normalized intensity 0..1.
   * Default: 0 'transparent' → 0.25 'blue' → 0.5 'cyan' → 0.75 'yellow' → 1 'red'.
   */
  gradient?: HeatmapGradient
  /**
   * Density value that maps to the top of the gradient. A number is a fixed
   * normalization; 'auto' estimates the accumulation-format-aware peak from
   * the data (recomputed when points change). Default 10.
   */
  maxIntensity?: number | "auto"
  /**
   * Maps normalized density into the gradient. 'adaptive' compresses high
   * dynamic ranges so weak positive density remains visible. Auto
   * optimization supplies 'adaptive'. Default 'linear'.
   */
  toneMapping?: HeatmapToneMapping
  /**
   * Accumulation texture precision. 'balanced' uses half-float accumulation
   * where available. 'high' uses 32-bit float accumulation when the renderer
   * exposes float blending and linear filtering, then falls back through the
   * balanced formats.
   * Default 'balanced'.
   */
  accumulationPrecision?: HeatmapAccumulationPrecision
  /**
   * WebGPU density-field implementation. 'auto' selects the tiled compute
   * gather for supported high-cardinality direct fields. 'raster' uses
   * instanced additive splats. 'gather' requests compute at every supported
   * direct field size and falls back to raster when device limits require it.
   * WebGL always uses raster. Default 'auto'.
   */
  webgpuDensity?: HeatmapWebgpuDensityMode
  /**
   * Scale of the accumulation render texture relative to the layer size.
   * 'adaptive' starts at 1 and lets the frame-time feedback loop step it
   * through [1, 0.85, 0.7, 0.5, 0.35, 0.25]. Default 'adaptive'.
   */
  resolution?: number | "adaptive"
  /**
   * Pre-aggregation of nearby points before splatting. Radius-following
   * datasets up to 12,000 points retain raw splats. A count transition through
   * 20,000 points blends into a continuous bilinear grid. An explicit cell size
   * uses weighted centroids. Default true.
   */
  aggregation?: boolean
  /** Aggregation grid cell size in px. Default radius / 4. */
  aggregationCellSize?: number
  /**
   * Source retention policy. 'retained' keeps every point for exact rebuilds.
   * 'aggregate' incrementally folds append batches into a fixed Cloud-in-Cell
   * grid, bounding retained memory by width, height, and aggregationCellSize.
   * Aggregate storage supports append-only sum fields with decay 0 and fixed
   * layer dimensions.
   * Default 'retained'.
   */
  pointStorage?: HeatmapPointStorage
  /**
   * Run aggregation in a Web Worker. 'auto' uses a worker when available and
   * falls back to inline main-thread aggregation otherwise. Default 'auto'.
   */
  worker?: boolean | "auto"
  /**
   * Per-frame fraction of accumulated intensity to remove (streaming mode):
   * the field is multiplied by `1 - decay` every frame. 0 disables decay,
   * small values (e.g. 0.02) give long trails. Default 0.
   */
  decay?: number
  /**
   * Colors by accumulated weight. The only supported mode is 'sum'.
   */
  aggregationMode?: HeatmapAggregationMode
  /**
   * Alpha floor written into the gradient LUT for any non-zero density, so
   * faint areas stay visible. 0 keeps the natural fade from transparent.
   * Default 0.
   */
  minOpacity?: number
}

export interface ResolvedHeatmapLayerOptions {
  width: number
  height: number
  optimization: HeatmapOptimizationMode
  radius: number
  minZoom: number | undefined
  maxZoom: number | undefined
  gradient: HeatmapGradient
  maxIntensity: number | "auto"
  toneMapping: HeatmapToneMapping
  accumulationPrecision: HeatmapAccumulationPrecision
  webgpuDensity: HeatmapWebgpuDensityMode
  resolution: number | "adaptive"
  aggregation: boolean
  aggregationCellSize: number
  pointStorage: HeatmapPointStorage
  worker: boolean | "auto"
  decay: number
  minOpacity: number
}

export const DEFAULT_GRADIENT: HeatmapGradient = {
  0: "transparent",
  0.25: "blue",
  0.5: "cyan",
  0.75: "yellow",
  1: "red",
}

export function assertPositiveFinite(name: string, value: number): void {
  if (!Number.isFinite(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive finite number`)
  }
}

export function assertFinite(name: string, value: number): void {
  if (!Number.isFinite(value)) {
    throw new RangeError(`${name} must be a finite number`)
  }
}

export function assertUnitInterval(name: string, value: number): void {
  if (!Number.isFinite(value) || value < 0 || value > 1) {
    throw new RangeError(`${name} must be between 0 and 1`)
  }
}

export function resolveOptions(
  options: HeatmapLayerOptions,
): ResolvedHeatmapLayerOptions {
  const optimization = options.optimization ?? "manual"
  const radius = options.radius ?? 25
  const maxIntensity =
    options.maxIntensity ?? (optimization === "auto" ? "auto" : 10)
  const toneMapping =
    options.toneMapping ?? (optimization === "auto" ? "adaptive" : "linear")
  const accumulationPrecision =
    options.accumulationPrecision ??
    (optimization === "auto" ? "high" : "balanced")
  const webgpuDensity = options.webgpuDensity ?? "auto"
  const resolution = options.resolution ?? "adaptive"
  const aggregationCellSize =
    options.aggregationCellSize ?? Math.max(1, radius / 4)
  const pointStorage = options.pointStorage ?? "retained"
  const decay = options.decay ?? 0
  const minOpacity = options.minOpacity ?? 0
  const { minZoom, maxZoom } = options

  assertPositiveFinite("width", options.width)
  assertPositiveFinite("height", options.height)
  if (!["manual", "auto"].includes(optimization)) {
    throw new RangeError("optimization must be 'manual' or 'auto'")
  }
  if (!["linear", "adaptive"].includes(toneMapping)) {
    throw new RangeError("toneMapping must be 'linear' or 'adaptive'")
  }
  assertPositiveFinite("radius", radius)
  if (minZoom !== undefined) {
    assertPositiveFinite("minZoom", minZoom)
  }
  if (maxZoom !== undefined) {
    assertPositiveFinite("maxZoom", maxZoom)
  }
  if (minZoom !== undefined && maxZoom !== undefined && minZoom > maxZoom) {
    throw new RangeError("minZoom must be less than or equal to maxZoom")
  }
  assertPositiveFinite("aggregationCellSize", aggregationCellSize)
  if (!["retained", "aggregate"].includes(pointStorage)) {
    throw new RangeError("pointStorage must be 'retained' or 'aggregate'")
  }
  if (typeof maxIntensity === "number") {
    assertPositiveFinite("maxIntensity", maxIntensity)
  }
  if (!["balanced", "high"].includes(accumulationPrecision)) {
    throw new RangeError("accumulationPrecision must be 'balanced' or 'high'")
  }
  if (!["auto", "raster", "gather"].includes(webgpuDensity)) {
    throw new RangeError("webgpuDensity must be 'auto', 'raster', or 'gather'")
  }
  if (typeof resolution === "number") {
    assertPositiveFinite("resolution", resolution)
  }
  const aggregationMode = (options as { aggregationMode?: string })
    .aggregationMode

  if (aggregationMode !== undefined && aggregationMode !== "sum") {
    throw new RangeError("aggregationMode currently supports only 'sum'")
  }
  assertUnitInterval("decay", decay)
  assertUnitInterval("minOpacity", minOpacity)
  if (pointStorage === "aggregate" && decay !== 0) {
    throw new RangeError("pointStorage 'aggregate' requires decay 0")
  }

  return {
    width: options.width,
    height: options.height,
    optimization,
    radius,
    minZoom,
    maxZoom,
    gradient: options.gradient ?? DEFAULT_GRADIENT,
    maxIntensity,
    toneMapping,
    accumulationPrecision,
    webgpuDensity,
    resolution,
    aggregation:
      pointStorage === "aggregate" ? false : (options.aggregation ?? true),
    aggregationCellSize,
    pointStorage,
    worker: pointStorage === "aggregate" ? false : (options.worker ?? "auto"),
    decay,
    minOpacity,
  }
}
