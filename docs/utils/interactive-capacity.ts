export const CAPACITY_WORLD_WIDTH = 720
export const CAPACITY_WORLD_HEIGHT = 380
export const CAPACITY_RADIUS = 8
export const CAPACITY_BATCH_SIZE = 250_000
export const AGGREGATE_CAPACITY_BATCH_SIZE = 500_000
export const AGGREGATE_CAPACITY_TARGETS = [
  1_000_000, 100_000_000, 1_000_000_000,
] as const
export const CAPACITY_TARGETS = [
  100_000, 250_000, 500_000, 1_000_000, 2_000_000, 4_000_000,
] as const

const CLUSTER_X = [0.5, 0.22, 0.34, 0.46, 0.62, 0.76, 0.35, 0.68]
const CLUSTER_Y = [0.5, 0.28, 0.66, 0.34, 0.7, 0.42, 0.8, 0.2]
const CLUSTER_RADIUS_X = [64, 82, 56, 76, 68, 54, 46, 48]
const CLUSTER_RADIUS_Y = [42, 36, 58, 44, 54, 40, 34, 32]

export interface FrameSummary {
  median: number
  p95: number
  p99: number
  max: number
}

export function formatCapacityCount(value: number): string {
  if (value >= 1e9) {
    const billions = value / 1e9

    return `${
      Number.isInteger(billions) ? billions.toFixed(0) : billions.toFixed(2)
    }B`
  }
  if (value >= 1e6) {
    const millions = value / 1e6

    return `${
      Number.isInteger(millions) ? millions.toFixed(0) : millions.toFixed(2)
    }M`
  }
  if (value >= 1e3) {
    const thousands = value / 1e3

    return `${
      Number.isInteger(thousands) ? thousands.toFixed(0) : thousands.toFixed(1)
    }k`
  }

  return Math.round(value).toString()
}

export function formatCapacityBytes(bytes: number): string {
  if (bytes >= 1024 ** 4) return `${(bytes / 1024 ** 4).toFixed(2)} TiB`
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GiB`

  return `${(bytes / 1024 ** 2).toFixed(1)} MiB`
}

export function formatCapacityDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "0s"
  if (seconds >= 3_600) return `${(seconds / 3_600).toFixed(1)}h`
  if (seconds >= 60) return `${(seconds / 60).toFixed(1)}m`

  return `${seconds.toFixed(seconds >= 10 ? 0 : 1)}s`
}

export function percentile(values: readonly number[], ratio: number): number {
  if (values.length === 0) return 0

  const sorted = values.toSorted((left, right) => left - right)
  const index = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil(sorted.length * ratio) - 1),
  )

  return sorted[index]!
}

export function summarizeFrames(values: readonly number[]): FrameSummary {
  return {
    median: percentile(values, 0.5),
    p95: percentile(values, 0.95),
    p99: percentile(values, 0.99),
    max: values.length === 0 ? 0 : Math.max(...values),
  }
}

export async function measureNativeFrameMs(
  measuredFrames = 36,
): Promise<number> {
  const intervals: number[] = []
  let previous = await new Promise<number>((resolve) =>
    requestAnimationFrame(resolve),
  )

  for (let frame = 0; frame < measuredFrames; frame++) {
    const timestamp = await new Promise<number>((resolve) =>
      requestAnimationFrame(resolve),
    )

    intervals.push(timestamp - previous)
    previous = timestamp
  }

  return percentile(intervals.slice(6), 0.5)
}

/**
 * Writes deterministic, value-1 records into one reusable interleaved batch.
 * `sourceStart` keeps chunked static preparation identical to one full fill.
 */
export function fillCapacityPoints(
  output: Float32Array,
  count: number,
  sourceStart: number,
  frame: number,
): number {
  const startedAt = performance.now()
  const motionX = Math.sin(frame * 0.017) * 28
  const motionY = Math.cos(frame * 0.013) * 18

  for (let localIndex = 0; localIndex < count; localIndex++) {
    const sourceIndex = sourceStart + localIndex
    const cluster = sourceIndex & 7
    const xHash = Math.imul(sourceIndex ^ 0x9e3779b9, 1_597_334_677) >>> 0
    const yHash = Math.imul(sourceIndex ^ 0x85ebca6b, 3_812_015_801) >>> 0
    const xTriangle =
      ((xHash & 0xffff) + ((xHash >>> 16) & 0xffff)) / 65_535 - 1
    const yTriangle =
      ((yHash & 0xffff) + ((yHash >>> 16) & 0xffff)) / 65_535 - 1
    const direction = (cluster & 1) === 0 ? 1 : -1
    const outputIndex = localIndex * 3

    output[outputIndex] =
      CAPACITY_WORLD_WIDTH * CLUSTER_X[cluster]! +
      xTriangle * CLUSTER_RADIUS_X[cluster]! +
      motionX * direction
    output[outputIndex + 1] =
      CAPACITY_WORLD_HEIGHT * CLUSTER_Y[cluster]! +
      yTriangle * CLUSTER_RADIUS_Y[cluster]! +
      motionY * -direction
    output[outputIndex + 2] = 1
  }

  return performance.now() - startedAt
}

/**
 * Writes deterministic, value-1 records for bounded-memory aggregate input.
 * The 32-bit hash repeats spatially after 2^32 records while every loop
 * iteration still enters the public API as one independent source record.
 */
export function fillAggregateCapacityPoints(
  output: Float32Array,
  count: number,
  sourceStart: number,
): number {
  const startedAt = performance.now()

  for (let localIndex = 0; localIndex < count; localIndex++) {
    const sourceIndex = (sourceStart + localIndex) >>> 0
    const xHash = Math.imul(sourceIndex ^ 0x9e3779b9, 1_597_334_677) >>> 0
    const yHash = Math.imul(sourceIndex ^ 0x85ebca6b, 3_812_015_801) >>> 0
    const outputIndex = localIndex * 3

    if ((sourceIndex & 3) === 0) {
      const cluster = (sourceIndex >>> 2) & 7
      const xTriangle =
        ((xHash & 0xffff) + ((xHash >>> 16) & 0xffff)) / 65_535 - 1
      const yTriangle =
        ((yHash & 0xffff) + ((yHash >>> 16) & 0xffff)) / 65_535 - 1

      output[outputIndex] =
        CAPACITY_WORLD_WIDTH * CLUSTER_X[cluster]! +
        xTriangle * CLUSTER_RADIUS_X[cluster]!
      output[outputIndex + 1] =
        CAPACITY_WORLD_HEIGHT * CLUSTER_Y[cluster]! +
        yTriangle * CLUSTER_RADIUS_Y[cluster]!
    } else {
      output[outputIndex] =
        (xHash / 4_294_967_296) * CAPACITY_WORLD_WIDTH
      output[outputIndex + 1] =
        (yHash / 4_294_967_296) * CAPACITY_WORLD_HEIGHT
    }
    output[outputIndex + 2] = 1
  }

  return performance.now() - startedAt
}
