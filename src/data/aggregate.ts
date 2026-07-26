/**
 * DOM-free spatial-hash aggregation shared by the main thread and the worker.
 * Scratch tables are generation-stamped so repeated calls cost no clearing
 * and no allocations once grown to size.
 */

export interface AggregationScratch {
  cellX: Int32Array
  cellY: Int32Array
  slot: Int32Array
  sum: Float32Array
  stamp: Int32Array
  generation: number
}

function nextPowerOfTwo(value: number): number {
  const target = Math.max(1, Math.ceil(value))
  let size = 1

  while (size < target) size *= 2

  return size
}

export function createAggregationScratch(tableSize = 4096): AggregationScratch {
  const size = nextPowerOfTwo(tableSize)

  return {
    cellX: new Int32Array(size),
    cellY: new Int32Array(size),
    slot: new Int32Array(size),
    sum: new Float32Array(size),
    stamp: new Int32Array(size),
    generation: 0,
  }
}

function ensureScratchCapacity(
  scratch: AggregationScratch,
  count: number,
): void {
  const currentSize = scratch.slot.length
  const validCurrentSize =
    currentSize > 0 && (currentSize & (currentSize - 1)) === 0

  if (validCurrentSize && count * 2 <= currentSize) return

  const size = nextPowerOfTwo(Math.max(currentSize, count * 2))

  scratch.cellX = new Int32Array(size)
  scratch.cellY = new Int32Array(size)
  scratch.slot = new Int32Array(size)
  scratch.sum = new Float32Array(size)
  scratch.stamp = new Int32Array(size)
  scratch.generation = 0
}

function hashCell(cx: number, cy: number): number {
  return (Math.imul(cx, 0x8da6b343) ^ Math.imul(cy, 0xd8163841)) >>> 0
}

/**
 * Merges points that fall into the same grid cell into their weighted
 * centroid with summed weight. Total weight is conserved.
 *
 * @param data interleaved (x, y, weight) triples
 * @param count number of input points
 * @param out interleaved output triples, capacity >= count
 * @returns number of output points
 */
export function aggregatePoints(
  data: Float32Array,
  count: number,
  cellSize: number,
  out: Float32Array,
  scratch: AggregationScratch,
): number {
  ensureScratchCapacity(scratch, count)

  const { cellX, cellY, slot, stamp } = scratch
  const mask = slot.length - 1
  const generation = ++scratch.generation
  const invCell = 1 / cellSize

  let outCount = 0

  for (let i = 0; i < count; i++) {
    const offset = i * 3
    const x = data[offset]!
    const y = data[offset + 1]!
    const w = data[offset + 2]!
    const cx = Math.floor(x * invCell)
    const cy = Math.floor(y * invCell)

    let index = hashCell(cx, cy) & mask

    while (
      stamp[index] === generation &&
      (cellX[index] !== cx || cellY[index] !== cy)
    ) {
      index = (index + 1) & mask
    }

    if (stamp[index] !== generation) {
      stamp[index] = generation
      cellX[index] = cx
      cellY[index] = cy
      slot[index] = outCount

      const outOffset = outCount * 3

      out[outOffset] = x * w
      out[outOffset + 1] = y * w
      out[outOffset + 2] = w
      outCount++
    } else {
      const outOffset = slot[index]! * 3

      out[outOffset] = out[outOffset]! + x * w
      out[outOffset + 1] = out[outOffset + 1]! + y * w
      out[outOffset + 2] = out[outOffset + 2]! + w
    }
  }

  for (let i = 0; i < outCount; i++) {
    const offset = i * 3
    const w = out[offset + 2]!

    if (w > 0) {
      out[offset] = out[offset]! / w
      out[offset + 1] = out[offset + 1]! / w
    }
  }

  return outCount
}

/**
 * Kernel taps for estimateMaxIntensity: the splat kernel
 * K(t) = max(0, 1 - t^2)^2 (t in units of kernel radius) sampled at the
 * center-to-center distances of a 9x9 window over a grid with cell =
 * radius/4, laid out as (dx + 4) * 9 + (dy + 4). The grid matches the
 * default aggregation cell, keeping the estimate consistent for both the
 * aggregated and the raw splat path.
 */
const ESTIMATE_WINDOW = 4
const ESTIMATE_TAPS = (() => {
  const size = ESTIMATE_WINDOW * 2 + 1
  const taps = new Float32Array(size * size)

  for (let dx = -ESTIMATE_WINDOW; dx <= ESTIMATE_WINDOW; dx++) {
    for (let dy = -ESTIMATE_WINDOW; dy <= ESTIMATE_WINDOW; dy++) {
      const t = Math.hypot(dx, dy) / ESTIMATE_WINDOW
      const k = t >= 1 ? 0 : (1 - t * t) ** 2

      taps[(dx + ESTIMATE_WINDOW) * size + (dy + ESTIMATE_WINDOW)] = k
    }
  }

  return taps
})()

/**
 * CPU-side estimate of the peak splat density, consistent with what the GPU
 * actually accumulates: the density at any point is Σ wᵢ·K(dist/radius) with
 * K(t) = max(0, 1 - t^2)^2, so each neighbor must be weighted by the kernel,
 * not by its raw weight (summing raw weights overestimates the true peak
 * ~3-4x, which normalizes everything but the hottest cell cores below the
 * LUT's alpha threshold and renders a mosaic of grid cells).
 *
 * Points are rasterized into a spatial hash with cell = radius/4, then the
 * peak is the max over occupied cells of the 9x9 kernel-weighted window sum
 * (the kernel's support is exactly 4 cells in every direction). Used by
 * maxIntensity 'auto' so no GPU readback is ever needed.
 */
export function estimateMaxIntensity(
  data: Float32Array,
  count: number,
  radius: number,
  scratch: AggregationScratch,
): number {
  if (count === 0) return 1

  ensureScratchCapacity(scratch, count)

  const { cellX, cellY, sum, stamp } = scratch
  const mask = stamp.length - 1
  const generation = ++scratch.generation
  const invCell = ESTIMATE_WINDOW / Math.max(1e-6, radius)
  const tapSize = ESTIMATE_WINDOW * 2 + 1

  for (let i = 0; i < count; i++) {
    const offset = i * 3
    const cx = Math.floor(data[offset]! * invCell)
    const cy = Math.floor(data[offset + 1]! * invCell)
    const w = data[offset + 2]!

    let index = hashCell(cx, cy) & mask

    while (
      stamp[index] === generation &&
      (cellX[index] !== cx || cellY[index] !== cy)
    ) {
      index = (index + 1) & mask
    }

    if (stamp[index] !== generation) {
      stamp[index] = generation
      cellX[index] = cx
      cellY[index] = cy
      sum[index] = w
    } else {
      sum[index] = sum[index]! + w
    }
  }

  let max = 0

  for (let index = 0; index <= mask; index++) {
    if (stamp[index] !== generation) continue

    const cx = cellX[index]!
    const cy = cellY[index]!
    let total = 0

    for (let dx = -ESTIMATE_WINDOW; dx <= ESTIMATE_WINDOW; dx++) {
      for (let dy = -ESTIMATE_WINDOW; dy <= ESTIMATE_WINDOW; dy++) {
        const tap =
          ESTIMATE_TAPS[(dx + ESTIMATE_WINDOW) * tapSize + (dy + ESTIMATE_WINDOW)]!

        if (tap === 0) continue

        const nx = cx + dx
        const ny = cy + dy
        let probe = hashCell(nx, ny) & mask

        while (stamp[probe] === generation) {
          if (cellX[probe] === nx && cellY[probe] === ny) {
            total += sum[probe]! * tap
            break
          }

          probe = (probe + 1) & mask
        }
      }
    }

    if (total > max) max = total
  }

  return Math.max(1, max)
}
