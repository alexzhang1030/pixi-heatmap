// Local copy of the pixi-heatmap public API contract.
// The library is implemented in the workspace root; once its dist types are
// stable these can be swapped for `import type { ... } from 'pixi-heatmap'`.

export interface HeatmapPoint {
  x: number
  y: number
  value?: number
}

export interface HeatmapLayerOptions {
  width: number
  height: number
  /** Kernel radius in px. Default 25. */
  radius?: number
  /** Color ramp stops, offset → color. Default: blue → red ramp. */
  gradient?: Record<number, string>
  /** Default: 'auto'. */
  maxIntensity?: number | 'auto'
  /** Accumulation buffer scale. Default: 'adaptive'. */
  resolution?: number | 'adaptive'
  /** Pre-aggregate nearby points. Default: true. */
  aggregation?: boolean
  /** Offload aggregation to a worker. Default: 'auto'. */
  worker?: boolean | 'auto'
  /** Per-frame heat decay (0 = persistent). Default: 0. */
  decay?: number
  /** Default: 'sum'. */
  aggregationMode?: 'sum' | 'mean'
  /** Default: 0. */
  minOpacity?: number
}

export interface HeatmapLayerLike {
  setPoints(points: HeatmapPoint[]): void
  addPoint(point: HeatmapPoint): void
  clear(): void
  setRadius(radius: number): void
  setGradient(gradient: Record<number, string>): void
  setMinOpacity(minOpacity: number): void
  setMaxIntensity(maxIntensity: number | 'auto'): void
  setZoom(zoom: number): void
  resumeAutoZoom(): void
  resize(width: number, height: number): void
  update(renderer: unknown): void
  destroy(): void
  /** Kernel scaling currently in effect (auto-tracked from worldTransform). */
  readonly zoom?: number
  /** Accumulation resolution currently in effect (exposed for diagnostics). */
  currentResolution?: number
}

export type HeatmapLayerCtor = new (options: HeatmapLayerOptions) => HeatmapLayerLike
