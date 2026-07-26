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
  denseSlot: Int32Array
  denseSum: Float32Array
  generation: number
}

export interface AggregationBounds {
  width: number
  height: number
  minX?: number
  minY?: number
}

interface DenseLayout {
  minCellX: number
  minCellY: number
  columns: number
  rows: number
  cells: number
}

const MAX_DENSE_CELLS = 4 * 1024 * 1024
const MAX_DENSE_CELLS_PER_POINT = 24

function nextPowerOfTwo(value: number): number {
  const target = Math.max(1, Math.ceil(value))
  let size = 1

  while (size < target) size *= 2

  return size
}

export function createAggregationScratch(tableSize = 4096): AggregationScratch {
  const size = nextPowerOfTwo(tableSize)
  const denseBuffer = new ArrayBuffer(0)

  return {
    cellX: new Int32Array(size),
    cellY: new Int32Array(size),
    slot: new Int32Array(size),
    sum: new Float32Array(size),
    stamp: new Int32Array(size),
    denseSlot: new Int32Array(denseBuffer),
    denseSum: new Float32Array(denseBuffer),
    generation: 0,
  }
}

function getDenseLayout(
  bounds: AggregationBounds | undefined,
  cellSize: number,
  count: number,
): DenseLayout | null {
  if (
    !bounds ||
    count <= 0 ||
    !Number.isFinite(cellSize) ||
    cellSize <= 0 ||
    !Number.isFinite(bounds.width) ||
    !Number.isFinite(bounds.height) ||
    bounds.width < 0 ||
    bounds.height < 0
  ) {
    return null
  }

  const minX = bounds.minX ?? 0
  const minY = bounds.minY ?? 0
  const minCellX = Math.floor(minX / cellSize)
  const minCellY = Math.floor(minY / cellSize)
  const maxCellX = Math.floor((minX + bounds.width) / cellSize)
  const maxCellY = Math.floor((minY + bounds.height) / cellSize)
  const columns = maxCellX - minCellX + 1
  const rows = maxCellY - minCellY + 1
  const cells = columns * rows

  if (
    !Number.isSafeInteger(cells) ||
    cells <= 0 ||
    cells > MAX_DENSE_CELLS ||
    cells > Math.max(4096, count * MAX_DENSE_CELLS_PER_POINT)
  ) {
    return null
  }

  return { minCellX, minCellY, columns, rows, cells }
}

function ensureDenseCapacity(scratch: AggregationScratch, cells: number): void {
  if (scratch.denseSlot.length >= cells) return

  const buffer = new ArrayBuffer(nextPowerOfTwo(cells) * 4)

  scratch.denseSlot = new Int32Array(buffer)
  scratch.denseSum = new Float32Array(buffer)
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

function nextScratchGeneration(scratch: AggregationScratch): number {
  const generation = (scratch.generation + 1) | 0

  if (generation <= 0) {
    scratch.stamp.fill(0)
    scratch.generation = 1

    return 1
  }

  scratch.generation = generation

  return generation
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
  bounds?: AggregationBounds,
): number {
  const layout = getDenseLayout(bounds, cellSize, count)

  if (layout) {
    const denseCount = aggregatePointsDense(
      data,
      count,
      cellSize,
      out,
      scratch,
      layout,
    )

    if (denseCount !== null) return denseCount
  }

  return aggregatePointsHash(data, count, cellSize, out, scratch)
}

function aggregatePointsDense(
  data: Float32Array,
  count: number,
  cellSize: number,
  out: Float32Array,
  scratch: AggregationScratch,
  layout: DenseLayout,
): number | null {
  ensureDenseCapacity(scratch, layout.cells)

  const grid = scratch.denseSlot

  grid.fill(0, 0, layout.cells)

  const invCell = 1 / cellSize
  let outCount = 0

  for (let i = 0; i < count; i++) {
    const offset = i * 3
    const x = data[offset]!
    const y = data[offset + 1]!
    const w = data[offset + 2]!
    const gridX = Math.floor(x * invCell) - layout.minCellX
    const gridY = Math.floor(y * invCell) - layout.minCellY

    if (
      gridX < 0 ||
      gridX >= layout.columns ||
      gridY < 0 ||
      gridY >= layout.rows
    ) {
      return null
    }

    const index = gridY * layout.columns + gridX
    const encodedSlot = grid[index]!

    if (encodedSlot === 0) {
      grid[index] = outCount + 1

      const outOffset = outCount * 3

      out[outOffset] = x * w
      out[outOffset + 1] = y * w
      out[outOffset + 2] = w
      outCount++
    } else {
      const outOffset = (encodedSlot - 1) * 3

      out[outOffset] = out[outOffset]! + x * w
      out[outOffset + 1] = out[outOffset + 1]! + y * w
      out[outOffset + 2] = out[outOffset + 2]! + w
    }
  }

  finalizeCentroids(out, outCount)

  return outCount
}

function aggregatePointsHash(
  data: Float32Array,
  count: number,
  cellSize: number,
  out: Float32Array,
  scratch: AggregationScratch,
): number {
  ensureScratchCapacity(scratch, count)

  const { cellX, cellY, slot, stamp } = scratch
  const mask = slot.length - 1
  const generation = nextScratchGeneration(scratch)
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

  finalizeCentroids(out, outCount)

  return outCount
}

function finalizeCentroids(out: Float32Array, outCount: number): void {
  for (let i = 0; i < outCount; i++) {
    const offset = i * 3
    const w = out[offset + 2]!

    if (w > 0) {
      out[offset] = out[offset]! / w
      out[offset + 1] = out[offset + 1]! / w
    }
  }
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
  bounds?: AggregationBounds,
): number {
  if (count === 0) return 1

  const cellSize = Math.max(1e-6, radius) / ESTIMATE_WINDOW
  const layout = getDenseLayout(bounds, cellSize, count)

  if (layout) {
    const denseMax = estimateMaxIntensityDense(
      data,
      count,
      cellSize,
      scratch,
      layout,
    )

    if (denseMax !== null) return denseMax
  }

  return estimateMaxIntensityHash(data, count, radius, scratch)
}

function estimateMaxIntensityDense(
  data: Float32Array,
  count: number,
  cellSize: number,
  scratch: AggregationScratch,
  layout: DenseLayout,
): number | null {
  ensureDenseCapacity(scratch, layout.cells)

  const grid = scratch.denseSum

  grid.fill(0, 0, layout.cells)

  const invCell = 1 / cellSize

  for (let i = 0; i < count; i++) {
    const offset = i * 3
    const gridX = Math.floor(data[offset]! * invCell) - layout.minCellX
    const gridY = Math.floor(data[offset + 1]! * invCell) - layout.minCellY

    if (
      gridX < 0 ||
      gridX >= layout.columns ||
      gridY < 0 ||
      gridY >= layout.rows
    ) {
      return null
    }

    const index = gridY * layout.columns + gridX

    grid[index] = grid[index]! + data[offset + 2]!
  }

  const tapSize = ESTIMATE_WINDOW * 2 + 1
  let max = 0

  for (let gridY = 0; gridY < layout.rows; gridY++) {
    for (let gridX = 0; gridX < layout.columns; gridX++) {
      if (grid[gridY * layout.columns + gridX] === 0) continue

      let total = 0

      for (let dx = -ESTIMATE_WINDOW; dx <= ESTIMATE_WINDOW; dx++) {
        const neighborX = gridX + dx

        if (neighborX < 0 || neighborX >= layout.columns) continue

        for (let dy = -ESTIMATE_WINDOW; dy <= ESTIMATE_WINDOW; dy++) {
          const neighborY = gridY + dy

          if (neighborY < 0 || neighborY >= layout.rows) continue

          const tap =
            ESTIMATE_TAPS[
              (dx + ESTIMATE_WINDOW) * tapSize + (dy + ESTIMATE_WINDOW)
            ]!

          if (tap === 0) continue

          total += grid[neighborY * layout.columns + neighborX]! * tap
        }
      }

      if (total > max) max = total
    }
  }

  return Math.max(1, max)
}

function estimateMaxIntensityHash(
  data: Float32Array,
  count: number,
  radius: number,
  scratch: AggregationScratch,
): number {
  ensureScratchCapacity(scratch, count)

  const { cellX, cellY, sum, stamp } = scratch
  const mask = stamp.length - 1
  const generation = nextScratchGeneration(scratch)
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
          ESTIMATE_TAPS[
            (dx + ESTIMATE_WINDOW) * tapSize + (dy + ESTIMATE_WINDOW)
          ]!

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
