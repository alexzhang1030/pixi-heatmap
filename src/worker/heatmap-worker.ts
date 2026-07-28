import {
  aggregatePoints,
  aggregatePointsContinuous,
  createAggregationScratch,
} from "../data/aggregate"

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

    const points = new Float32Array(job.points)
    const out = new Float32Array(job.out)
    let count = job.count

    if (job.strategy === "raw") {
      out.set(points.subarray(0, job.count * 3))
    } else {
      const aggregate =
        job.strategy === "continuous"
          ? aggregatePointsContinuous
          : aggregatePoints

      count = aggregate(points, job.count, job.cellSize, out, scratch, {
        width: job.width,
        height: job.height,
      })
    }

    const result: AggregateResult = {
      type: "result",
      id: job.id,
      points: job.points,
      out: job.out,
      count,
    }

    scope.postMessage(result, [job.points, job.out])
  })
}
