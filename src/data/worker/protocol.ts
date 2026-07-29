import type { AccumulationEstimateFormat, AggregationStats } from "../aggregate"

export type AggregationStrategy = "centroid" | "continuous" | "raw"

export interface AutoMaxCalibrationRequest {
  radii: number[]
  format: AccumulationEstimateFormat
  resolutionScale: number
  width: number
  height: number
}

export interface AutoMaxCalibrationSample {
  radius: number
  value: number
}

export interface AutoMaxCalibrationResult {
  radii: number[]
  format: AccumulationEstimateFormat
  resolutionScale: number
  width: number
  height: number
  floor: number
  ceiling: number
  minWeight: number
  samples: AutoMaxCalibrationSample[]
}

export interface AggregateJob {
  type: "aggregate"
  id: number
  /**
   * Transferred in place. The first `count` triples hold source points;
   * continuous jobs reserve capacity for up to `2 * count` result triples.
   */
  buffer: ArrayBuffer
  count: number
  cellSize: number
  strategy: AggregationStrategy
  minimumRawMix: number
  width: number
  height: number
  calibration: AutoMaxCalibrationRequest | null
}

export interface AggregateResult {
  type: "result"
  id: number
  /** Transferred back holding the in-place aggregated triples. */
  buffer: ArrayBuffer
  count: number
  stats: AggregationStats
  calibration: AutoMaxCalibrationResult | null
}
