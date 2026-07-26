import { aggregatePoints, createAggregationScratch } from "../data/aggregate"

import type { AggregateJob, AggregateResult } from "../data/worker/protocol"

interface WorkerScope {
  onmessage: (event: MessageEvent<AggregateJob>) => void | null
  postMessage(message: AggregateResult, transfer: Transferable[]): void
}

const scope =
  typeof self === "object" ? self as unknown as WorkerScope : undefined

if (scope) {
  const scratch = createAggregationScratch()

  scope.onmessage = (event) => {
    const job = event.data

    if (job.type !== "aggregate") return

    const points = new Float32Array(job.points)
    const out = new Float32Array(job.out)
    const count = aggregatePoints(
      points,
      job.count,
      job.cellSize,
      out,
      scratch,
      { width: job.width, height: job.height },
    )

    const result: AggregateResult = {
      type: "result",
      id: job.id,
      points: job.points,
      out: job.out,
      count,
    }

    scope.postMessage(result, [job.points, job.out])
  }
}

export {}
