import type { AggregationStats } from "../aggregate"

export type AggregationStrategy = "centroid" | "continuous" | "raw"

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
}

export interface AggregateResult {
  type: "result"
  id: number
  /** Transferred back holding the in-place aggregated triples. */
  buffer: ArrayBuffer
  count: number
  stats: AggregationStats
}
