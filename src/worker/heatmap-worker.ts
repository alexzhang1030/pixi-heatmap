import {
  aggregatePoints,
  aggregatePointsContinuous,
  createAggregationScratch,
  estimateRenderedMaxIntensity,
} from "../data/aggregate"

import type { AggregationStats } from "../data/aggregate"
import type {
  AggregateJob,
  AggregateResult,
  AutoMaxCalibrationResult,
} from "../data/worker/protocol"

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

    const calibration: AutoMaxCalibrationResult | null = job.calibration
      ? {
          ...job.calibration,
          floor: maxWeight(out, count),
          ceiling: totalWeight(out, count),
          minWeight: minWeight(out, count),
          samples: job.calibration.radii.map((radius) => ({
            radius,
            value: estimateRenderedMaxIntensity(
              out,
              count,
              radius,
              scratch,
              { width: job.width, height: job.height },
              job.calibration!.format,
              job.calibration!.resolutionScale,
            ),
          })),
        }
      : null

    const result: AggregateResult = {
      type: "result",
      id: job.id,
      buffer: job.buffer,
      count,
      stats,
      calibration,
    }

    scope.postMessage(result, [job.buffer])
  })
}

function maxWeight(data: Float32Array, count: number): number {
  let result = 0

  for (let offset = 2; offset < count * 3; offset += 3) {
    result = Math.max(result, data[offset]!)
  }

  return result
}

function totalWeight(data: Float32Array, count: number): number {
  let result = 0

  for (let offset = 2; offset < count * 3; offset += 3) {
    result += data[offset]!
  }

  return result
}

function minWeight(data: Float32Array, count: number): number {
  let result = Number.POSITIVE_INFINITY

  for (let offset = 2; offset < count * 3; offset += 3) {
    const weight = data[offset]!

    if (weight > 0) result = Math.min(result, weight)
  }

  return Number.isFinite(result) ? result : 0
}
