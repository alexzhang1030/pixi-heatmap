export interface AggregateJob {
  type: "aggregate"
  id: number
  /** Transferred. Interleaved float32 (x, y, weight) triples. */
  points: ArrayBuffer
  /** Transferred. Same byte length as points, filled by the worker. */
  out: ArrayBuffer
  count: number
  cellSize: number
  width: number
  height: number
}

export interface AggregateResult {
  type: "result"
  id: number
  /** Transferred back so the main thread can reuse it (ping-pong). */
  points: ArrayBuffer
  /** Transferred back holding the aggregated triples. */
  out: ArrayBuffer
  count: number
}
