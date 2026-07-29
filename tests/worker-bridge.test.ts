import { describe, expect, it } from "vitest"

import { WorkerAggregator } from "../src/data/worker/bridge"

import type { AggregateJob, AggregateResult } from "../src/data/worker/protocol"
import type { AggregateJobInput } from "../src/data/worker/bridge"
import type { AggregationStats } from "../src/data/aggregate"

type FakeMessageListener = (event: MessageEvent<AggregateResult>) => void
type FakeErrorListener = () => void
type FakeWorkerListener = FakeMessageListener | FakeErrorListener

interface DeliveredResult {
  end: number
  count: number
}

function rawStats(count: number): AggregationStats {
  return {
    effectiveStrategy: "raw",
    path: "raw",
    inputCount: count,
    activeCount: count,
    gridNodeCount: 0,
    compressionRatio: 1,
    rawMix: 1,
    gridMix: 0,
  }
}

/** Manual-pump worker stand-in: captures posted jobs, answers on demand. */
class FakeWorker {
  private _messageListener: FakeMessageListener | null = null
  private _errorListener: FakeErrorListener | null = null
  jobs: AggregateJob[] = []

  postMessage(job: AggregateJob): void {
    this.jobs.push(job)
  }

  addEventListener(
    type: "message" | "error",
    listener: FakeWorkerListener,
  ): void {
    if (type === "message") {
      this._messageListener = (listener as FakeMessageListener)
    } else {
      this._errorListener = (listener as FakeErrorListener)
    }
  }

  /** Answers the oldest unanswered job with identity aggregation. */
  answerNext(idOffset = 0): void {
    const job = this.jobs.shift()

    if (!job) throw new Error("no job to answer")

    this._messageListener?.({
      data: {
        type: "result",
        id: job.id + idOffset,
        buffer: job.buffer,
        count: job.count,
        stats: rawStats(job.count),
        calibration: null,
      },
    } as MessageEvent<AggregateResult>)
  }

  terminate(): void {}

  fail(): void {
    this._errorListener?.()
  }
}

function makeJob(
  end: number,
  generation = 0,
  sourceVersion = 0,
): AggregateJobInput {
  return {
    data: new Float32Array(end * 3).fill(1),
    count: end,
    cellSize: 8,
    strategy: "centroid",
    minimumRawMix: 0,
    width: 100,
    height: 100,
    calibration: null,
    kind: "full",
    start: 0,
    end,
    generation,
    sourceVersion,
    configKey: `${generation}:8:centroid:100:100`,
  }
}

describe("WorkerAggregator", () => {
  it("reserves a double-capacity in-place buffer for continuous jobs", () => {
    const worker = new FakeWorker()
    const aggregator = new WorkerAggregator(worker as unknown as Worker)

    aggregator.submit({ ...makeJob(3), strategy: "continuous" }, () => {})

    expect(worker.jobs[0]?.buffer.byteLength).toBe(3 * 3 * 4 * 2)

    worker.answerNext()
    aggregator.dispose()
  })

  it("delivers a result to the callback of the job that produced it", () => {
    const worker = new FakeWorker()
    const agg = new WorkerAggregator(worker as unknown as Worker)
    const delivered: DeliveredResult[] = []

    // Job A goes in flight; the owner retains job B while the bridge is busy.
    expect(
      agg.submit(makeJob(3), (_out, count, request) =>
        delivered.push({ end: request.end, count }),
      ),
    ).toBe(true)
    expect(
      agg.submit(makeJob(7), (_out, count, request) =>
        delivered.push({ end: request.end, count }),
      ),
    ).toBe(false)

    worker.answerNext()
    expect(delivered).toEqual([{ end: 3, count: 3 }])

    expect(
      agg.submit(makeJob(7), (_out, count, request) =>
        delivered.push({ end: request.end, count }),
      ),
    ).toBe(true)
    worker.answerNext()
    expect(delivered).toEqual([
      { end: 3, count: 3 },
      { end: 7, count: 7 },
    ])

    agg.dispose()
  })

  it("returns busy so the owner retains desired coverage", () => {
    const worker = new FakeWorker()
    const agg = new WorkerAggregator(worker as unknown as Worker)
    const delivered: number[] = []

    expect(
      agg.submit(makeJob(1), (_o, _c, request) => delivered.push(request.end)),
    ).toBe(true)
    expect(
      agg.submit(makeJob(5), (_o, _c, request) => delivered.push(request.end)),
    ).toBe(false)
    expect(worker.jobs).toHaveLength(1)

    worker.answerNext()
    expect(delivered).toEqual([1])
    expect(worker.jobs).toHaveLength(0)

    expect(
      agg.submit(makeJob(5), (_o, _c, request) => delivered.push(request.end)),
    ).toBe(true)
    worker.answerNext()
    expect(delivered).toEqual([1, 5])

    agg.dispose()
  })

  it("delivers the immutable request metadata captured at submission", () => {
    const worker = new FakeWorker()
    const agg = new WorkerAggregator(worker as unknown as Worker)
    const request = makeJob(3, 4, 7)
    const seen: Array<[number, number, string]> = []

    agg.submit(request, (_out, _count, completed) => {
      seen.push([
        completed.generation,
        completed.sourceVersion,
        completed.configKey,
      ])
    })
    Object.assign(request, {
      generation: 99,
      sourceVersion: 99,
      configKey: "mutated",
    })
    worker.answerNext()

    expect(seen).toEqual([[4, 7, "4:8:centroid:100:100"]])

    agg.dispose()
  })

  it("skips empty requests and remains available", () => {
    const worker = new FakeWorker()
    const agg = new WorkerAggregator(worker as unknown as Worker)

    expect(agg.submit(makeJob(0), () => {})).toBe(false)
    expect(worker.jobs.length).toBe(0)

    const seen: number[] = []

    agg.submit(makeJob(4), (_o, _c, request) => seen.push(request.end))
    expect(worker.jobs.length).toBe(1)

    worker.answerNext()
    expect(seen).toEqual([4])

    agg.dispose()
  })

  it("reports worker failures to the owner", () => {
    const worker = new FakeWorker()
    let failures = 0
    const agg = new WorkerAggregator(
      worker as unknown as Worker,
      () => failures++,
    )

    agg.submit(makeJob(4), () => {})
    worker.fail()

    expect(failures).toBe(1)
    agg.dispose()
  })

  it("reports a mismatched result id as a protocol failure", () => {
    const worker = new FakeWorker()
    let failures = 0
    const agg = new WorkerAggregator(
      worker as unknown as Worker,
      () => failures++,
    )

    agg.submit(makeJob(4), () => {})
    worker.answerNext(1)

    expect(failures).toBe(1)
    expect(agg.busy).toBe(false)

    agg.dispose()
  })

  it("caps retained transferable buffers by total bytes", () => {
    const worker = new FakeWorker()
    const agg = new WorkerAggregator(worker as unknown as Worker, () => {}, 64)

    agg.submit(makeJob(4), (out) => {
      agg.release(out.buffer as ArrayBuffer)
    })
    worker.answerNext()

    expect(Reflect.get(agg, "_poolBytes")).toBe(48)
    expect(Reflect.get(agg, "_pool")).toHaveLength(1)

    agg.dispose()
  })
})
