import {
  aggregatePoints,
  aggregatePointsContinuous,
  createAggregationScratch,
} from "../data/aggregate"

import type { AggregationStats } from "../data/aggregate"
import type { AggregateJob, AggregateResult } from "../data/worker/protocol"

interface WorkerScope {
  addEventListener(
    type: "message",
    listener: (event: MessageEvent<AggregateJob>) => void,
  ): void
  postMessage(message: AggregateResult, transfer: Transferable[]): void
}

const scope =
  typeof self === "object" ? self as unknown as WorkerScope : undefined

if (scope) {
  const scratch = createAggregationScratch()

  scope.addEventListener("message", (event) => {
    const job = event.data

    if (job.type !== "aggregate") return

    const points = new Float32Array(job.buffer, 0, job.count * 3)
    const outputCount = job.count * (job.strategy === "continuous" ? 2 : 1)
    const out = new Float32Array(job.buffer, 0, outputCount * 3)
    let count = job.count
    const stats: AggregationStats = {
      effectiveStrategy: job.strategy === "raw" ? "raw" : "centroid",
      path: job.strategy === "raw" ? "raw" : "centroid",
      inputCount: job.count,
      activeCount: job.count,
      gridNodeCount: 0,
      compressionRatio: job.strategy === "raw" ? 1 : count / job.count,
      rawMix: job.strategy === "raw" ? 1 : 0,
      gridMix: job.strategy === "raw" ? 0 : 1,
    }

    if (job.strategy !== "raw") {
      const aggregate =
        job.strategy === "continuous"
          ? aggregatePointsContinuous
          : aggregatePoints

      count =
        job.strategy === "continuous"
          ? aggregate(
              points,
              job.count,
              job.cellSize,
              out,
              scratch,
              { width: job.width, height: job.height },
              stats,
              job.minimumRawMix,
            )
          : aggregate(points, job.count, job.cellSize, out, scratch, {
              width: job.width,
              height: job.height,
            })
      if (job.strategy === "centroid") {
        stats.activeCount = job.count
        stats.compressionRatio = count / job.count
      }
    }

    const result: AggregateResult = {
      type: "result",
      id: job.id,
      buffer: job.buffer,
      count,
      stats,
    }

    scope.postMessage(result, [job.buffer])
  })
}
