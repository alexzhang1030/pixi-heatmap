import { describe, expect, it } from "vitest"

import { WorkerAggregator } from "../src/data/worker/bridge"

import type { AggregateJob, AggregateResult } from "../src/data/worker/protocol"
import type { AggregateJobInput } from "../src/data/worker/bridge"

type FakeMessageListener = (event: MessageEvent<AggregateResult>) => void
type FakeErrorListener = () => void
type FakeWorkerListener = FakeMessageListener | FakeErrorListener

interface DeliveredResult {
  end: number
  count: number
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
  answerNext(): void {
    const job = this.jobs.shift()

    if (!job) throw new Error("no job to answer")

    const out = new Float32Array(job.out)

    out.set(new Float32Array(job.points).subarray(0, job.count * 3))
    this._messageListener?.({
      data: {
        type: "result",
        id: job.id,
        points: job.points,
        out: out.buffer,
        count: job.count,
      },
    } as MessageEvent<AggregateResult>)
  }

  terminate(): void {}

  fail(): void {
    this._errorListener?.()
  }
}

function makeJob(end: number, epoch = 0): AggregateJobInput {
  return {
    data: new Float32Array(end * 3).fill(1),
    count: end,
    cellSize: 8,
    strategy: "centroid",
    width: 100,
    height: 100,
    end,
    epoch,
  }
}

describe("WorkerAggregator", () => {
  it("provides continuous jobs with a two-source output buffer", () => {
    const worker = new FakeWorker()
    const aggregator = new WorkerAggregator(worker as unknown as Worker)

    aggregator.submit(
      () => ({ ...makeJob(3), strategy: "continuous" }),
      () => {},
    )

    expect(worker.jobs[0]?.out.byteLength).toBe(
      (worker.jobs[0]?.points.byteLength ?? 0) * 2,
    )

    worker.answerNext()
    aggregator.dispose()
  })

  it("delivers a result to the callback of the job that produced it", () => {
    const worker = new FakeWorker()
    const agg = new WorkerAggregator(worker as unknown as Worker)
    const delivered: DeliveredResult[] = []

    // Job A goes in flight; job B queues behind it (latest-wins slot).
    agg.submit(
      () => makeJob(3),
      (out, count, end) => delivered.push({ end, count }),
    )
    agg.submit(
      () => makeJob(7),
      (out, count, end) => delivered.push({ end, count }),
    )

    // A's result must land on A's callback (end 3), not B's (end 7) —
    // mispairing would advance the consumer's coverage cursor past points
    // that were never aggregated.
    worker.answerNext()
    expect(delivered).toEqual([{ end: 3, count: 3 }])

    worker.answerNext()
    expect(delivered).toEqual([
      { end: 3, count: 3 },
      { end: 7, count: 7 },
    ])

    agg.dispose()
  })

  it("replaces the pending job latest-wins and runs the replacement lazily", () => {
    const worker = new FakeWorker()
    const agg = new WorkerAggregator(worker as unknown as Worker)
    const delivered: number[] = []

    agg.submit(
      () => makeJob(1),
      (_o, _c, end) => delivered.push(end),
    )
    // B is replaced by C before it ever runs — the consumer re-covers the
    // skipped range through its own cursor, so nothing is lost downstream.
    agg.submit(
      () => makeJob(2),
      (_o, _c, end) => delivered.push(end),
    )
    agg.submit(
      () => makeJob(5),
      (_o, _c, end) => delivered.push(end),
    )

    worker.answerNext() // job 1
    expect(delivered).toEqual([1])
    // After A lands, the pending factory runs: only one more job is sent.
    expect(worker.jobs.length).toBe(1)

    worker.answerNext() // job 5
    expect(delivered).toEqual([1, 5])

    agg.dispose()
  })

  it("evaluates the factory at send time, not submit time", () => {
    const worker = new FakeWorker()
    const agg = new WorkerAggregator(worker as unknown as Worker)

    let coverage = 3
    const seen: number[] = []

    agg.submit(
      () => makeJob(coverage),
      () => {},
    )
    // The pending job is queued while coverage is 3, but by the time it
    // actually sends the cursor has moved on — it must see the new value.
    agg.submit(
      () => makeJob(coverage),
      (_o, _c, end) => seen.push(end),
    )
    coverage = 9

    worker.answerNext()
    worker.answerNext()
    expect(seen).toEqual([9])

    agg.dispose()
  })

  it("skips sending when the factory reports nothing new", () => {
    const worker = new FakeWorker()
    const agg = new WorkerAggregator(worker as unknown as Worker)

    agg.submit(
      () => null,
      () => {},
    )
    expect(worker.jobs.length).toBe(0)

    // A null return must not leave the aggregator busy: the next real job
    // sends immediately.
    const seen: number[] = []

    agg.submit(
      () => makeJob(4),
      (_o, _c, end) => seen.push(end),
    )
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

    agg.submit(
      () => makeJob(4),
      () => {},
    )
    worker.fail()

    expect(failures).toBe(1)
    agg.dispose()
  })
})
