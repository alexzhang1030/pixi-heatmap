import type {
  HeatmapLayer,
  HeatmapLayerOptions,
  HeatmapPoint,
} from "pixi-heatmap"

export type { HeatmapLayerOptions, HeatmapPoint }

export type HeatmapLayerLike = HeatmapLayer

export type HeatmapLayerCtor = new (
  options: HeatmapLayerOptions,
) => HeatmapLayer
