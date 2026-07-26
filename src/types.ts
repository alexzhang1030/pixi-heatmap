export interface HeatmapPoint {
  x: number
  y: number
  value?: number
}

export type HeatmapGradient = Record<number, string>

export type HeatmapAggregationMode = "sum" | "mean"

export interface HeatmapLayerOptions {
  width: number
  height: number
  /** Splat kernel radius in px (layer-local units). Default 25. */
  radius?: number
  /**
   * Color stops mapped to normalized intensity 0..1.
   * Default: 0 'transparent' → 0.25 'blue' → 0.5 'cyan' → 0.75 'yellow' → 1 'red'.
   */
  gradient?: HeatmapGradient
  /**
   * Density value that maps to the top of the gradient. A number is a fixed
   * normalization; 'auto' estimates the peak density from the data (recomputed
   * when points change). Default 10.
   */
  maxIntensity?: number | "auto"
  /**
   * Scale of the accumulation render texture relative to the layer size.
   * 'adaptive' starts at 1 and lets the frame-time feedback loop step it
   * through [1, 0.85, 0.7, 0.5, 0.35, 0.25]. Default 'adaptive'.
   */
  resolution?: number | "adaptive"
  /**
   * Spatial-hash aggregation of nearby points before splatting (sum of
   * weights at the weighted centroid). Visually lossless while the cell size
   * is much smaller than the radius. Default true.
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
   * 'sum' colors by accumulated weight; 'mean' divides by the accumulated
   * point count stored in the green channel. Default 'sum'.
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
  gradient: HeatmapGradient
  maxIntensity: number | "auto"
  resolution: number | "adaptive"
  aggregation: boolean
  aggregationCellSize: number
  worker: boolean | "auto"
  decay: number
  aggregationMode: HeatmapAggregationMode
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
  const resolution = options.resolution ?? "adaptive"
  const aggregationCellSize =
    options.aggregationCellSize ?? Math.max(1, radius / 4)
  const decay = options.decay ?? 0
  const minOpacity = options.minOpacity ?? 0

  assertPositiveFinite("width", options.width)
  assertPositiveFinite("height", options.height)
  assertPositiveFinite("radius", radius)
  assertPositiveFinite("aggregationCellSize", aggregationCellSize)
  if (typeof maxIntensity === "number") {
    assertPositiveFinite("maxIntensity", maxIntensity)
  }
  if (typeof resolution === "number") {
    assertPositiveFinite("resolution", resolution)
  }
  assertUnitInterval("decay", decay)
  assertUnitInterval("minOpacity", minOpacity)

  return {
    width: options.width,
    height: options.height,
    radius,
    gradient: options.gradient ?? DEFAULT_GRADIENT,
    maxIntensity,
    resolution,
    aggregation: options.aggregation ?? true,
    aggregationCellSize,
    worker: options.worker ?? "auto",
    decay,
    aggregationMode: options.aggregationMode ?? "sum",
    minOpacity,
  }
}
