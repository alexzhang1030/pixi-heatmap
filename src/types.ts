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

export interface HeatmapLayerOptions {
  width: number
  height: number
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
   * Accumulation texture precision. 'balanced' uses half-float accumulation
   * where available. 'high' uses 32-bit float accumulation when the renderer
   * exposes float blending and linear filtering, then falls back through the
   * balanced formats.
   * Default 'balanced'.
   */
  accumulationPrecision?: HeatmapAccumulationPrecision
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
  radius: number
  minZoom: number | undefined
  maxZoom: number | undefined
  gradient: HeatmapGradient
  maxIntensity: number | "auto"
  accumulationPrecision: HeatmapAccumulationPrecision
  resolution: number | "adaptive"
  aggregation: boolean
  aggregationCellSize: number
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
  const radius = options.radius ?? 25
  const maxIntensity = options.maxIntensity ?? 10
  const accumulationPrecision = options.accumulationPrecision ?? "balanced"
  const resolution = options.resolution ?? "adaptive"
  const aggregationCellSize =
    options.aggregationCellSize ?? Math.max(1, radius / 4)
  const decay = options.decay ?? 0
  const minOpacity = options.minOpacity ?? 0
  const { minZoom, maxZoom } = options

  assertPositiveFinite("width", options.width)
  assertPositiveFinite("height", options.height)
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
  if (typeof maxIntensity === "number") {
    assertPositiveFinite("maxIntensity", maxIntensity)
  }
  if (!["balanced", "high"].includes(accumulationPrecision)) {
    throw new RangeError(
      "accumulationPrecision must be 'balanced' or 'high'",
    )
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

  return {
    width: options.width,
    height: options.height,
    radius,
    minZoom,
    maxZoom,
    gradient: options.gradient ?? DEFAULT_GRADIENT,
    maxIntensity,
    accumulationPrecision,
    resolution,
    aggregation: options.aggregation ?? true,
    aggregationCellSize,
    worker: options.worker ?? "auto",
    decay,
    minOpacity,
  }
}
