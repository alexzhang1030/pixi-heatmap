/**
 * DOM-free spatial-hash aggregation shared by the main thread and the worker.
 * Scratch tables are generation-stamped so repeated calls cost no clearing
 * and no allocations once grown to size.
 */

export interface AggregationScratch {
  cellX: Float64Array
  cellY: Float64Array
  slot: Int32Array
  stamp: Int32Array
  denseSlot: Int32Array
  denseSum: Float32Array
  denseStamp: Int32Array
  continuousWeight: Float64Array
  estimateData: Float32Array
  pointNext: Int32Array
  candidateIndex: Int32Array
  candidateValue: Float64Array
  mode: Float64Array
  generation: number
  denseGeneration: number
}

export interface AggregationBounds {
  width: number
  height: number
  minX?: number
  minY?: number
}

export type IntensityEstimatePrecision = "float32" | "float16" | "unorm8"
export type AccumulationEstimateFormat = "r32float" | "r16float" | "r8unorm"

export interface AggregationStats {
  effectiveStrategy: "raw" | "centroid" | "grid" | "blend"
  path: "raw" | "centroid" | "dense" | "sparse"
  inputCount: number
  activeCount: number
  gridNodeCount: number
  compressionRatio: number
  rawMix: number
  gridMix: number
}

type AggregationJobStrategy = "centroid" | "continuous" | "raw"

interface DenseLayout {
  minCellX: number
  minCellY: number
  columns: number
  rows: number
  cells: number
}

const MAX_DENSE_CELLS = 4 * 1024 * 1024
const MAX_DENSE_CELLS_PER_POINT = 24
const CONTINUOUS_RAW_BLEND_START = 0.75
const CONTINUOUS_COMPONENT_EPSILON = 0.01
const FLOAT16_SAFE_ACCUMULATION = 32_752
const UNORM8_VISIBLE_STEP = 1.01 / 255

export function accumulationWeightScale(
  format: AccumulationEstimateFormat,
  totalWeight: number,
  minWeight: number,
  maxIntensity: number,
): number {
  if (format === "r32float") return 1

  if (format === "r16float") {
    if (totalWeight <= FLOAT16_SAFE_ACCUMULATION) return 1

    return 2 ** Math.floor(Math.log2(FLOAT16_SAFE_ACCUMULATION / totalWeight))
  }

  const domainScale = 1 / Math.max(1e-6, maxIntensity)
  const contributionScale =
    minWeight > 0 ? UNORM8_VISIBLE_STEP / minWeight : domainScale

  return Math.max(domainScale, contributionScale)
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
    cellX: new Float64Array(size),
    cellY: new Float64Array(size),
    slot: new Int32Array(size),
    stamp: new Int32Array(size),
    denseSlot: new Int32Array(0),
    denseSum: new Float32Array(0),
    denseStamp: new Int32Array(0),
    continuousWeight: new Float64Array(0),
    estimateData: new Float32Array(0),
    pointNext: new Int32Array(0),
    candidateIndex: new Int32Array(8),
    candidateValue: new Float64Array(8),
    mode: new Float64Array(4),
    generation: 0,
    denseGeneration: 0,
  }
}

export function createAggregationStats(
  strategy: AggregationJobStrategy,
  inputCount: number,
): AggregationStats {
  return {
    effectiveStrategy: strategy === "raw" ? "raw" : "centroid",
    path: strategy === "raw" ? "raw" : "centroid",
    inputCount,
    activeCount: inputCount,
    gridNodeCount: 0,
    compressionRatio: strategy === "raw" ? 1 : 0,
    rawMix: strategy === "raw" ? 1 : 0,
    gridMix: strategy === "raw" ? 0 : 1,
  }
}

export function runAggregateJob(
  data: Float32Array,
  count: number,
  cellSize: number,
  out: Float32Array,
  scratch: AggregationScratch,
  bounds: AggregationBounds | undefined,
  strategy: AggregationJobStrategy,
  stats: AggregationStats,
  minimumRawMix = 0,
): number {
  if (strategy === "raw") {
    out.set(data.subarray(0, count * 3))

    return count
  }
  if (strategy === "continuous") {
    return aggregatePointsContinuous(
      data,
      count,
      cellSize,
      out,
      scratch,
      bounds,
      stats,
      minimumRawMix,
    )
  }
  const outCount = aggregatePoints(
    data,
    count,
    cellSize,
    out,
    scratch,
    bounds,
  )

  stats.compressionRatio = count > 0 ? outCount / count : 0

  return outCount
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

function getContinuousDenseLayout(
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
  const minCellX = Math.floor(minX / cellSize - 0.5)
  const minCellY = Math.floor(minY / cellSize - 0.5)
  const maxCellX = Math.floor((minX + bounds.width) / cellSize - 0.5) + 1
  const maxCellY = Math.floor((minY + bounds.height) / cellSize - 0.5) + 1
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

  const capacity = nextPowerOfTwo(cells)

  scratch.denseSlot = new Int32Array(capacity)
  scratch.denseSum = new Float32Array(capacity)
  scratch.denseStamp = new Int32Array(capacity)
  scratch.denseGeneration = 0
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

  scratch.cellX = new Float64Array(size)
  scratch.cellY = new Float64Array(size)
  scratch.slot = new Int32Array(size)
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

function nextDenseGeneration(scratch: AggregationScratch): number {
  const generation = (scratch.denseGeneration + 1) | 0

  if (generation <= 0) {
    scratch.denseStamp.fill(0)
    scratch.denseGeneration = 1

    return 1
  }

  scratch.denseGeneration = generation

  return generation
}

/**
 * Merges points that fall into the same grid cell into their weighted
 * centroid with summed weight. Total weight is conserved.
 *
 * @param data interleaved (x, y, weight) triples
 * @param count number of input points
 * @param out interleaved output triples, capacity >= count; may start at the
 * same backing-buffer offset as `data`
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

  if (
    layout &&
    (!sharesBackingStart(data, out) ||
      pointsFitDenseLayout(data, count, cellSize, layout))
  ) {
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

/**
 * Distributes each point over the four surrounding grid nodes with bilinear
 * weights. Node weights and positions evolve continuously as cell size
 * changes, while total input weight is conserved. As compression approaches
 * 1:1, the same accumulation field eases from grid nodes to raw points.
 * Capacity for up to twice the input count preserves that transition. Input
 * and output may share the same backing-buffer start.
 */
export function aggregatePointsContinuous(
  data: Float32Array,
  count: number,
  cellSize: number,
  out: Float32Array,
  scratch: AggregationScratch,
  bounds?: AggregationBounds,
  stats?: AggregationStats,
  minimumRawMix = 0,
): number {
  const activeCount = countPositiveWeights(data, count)

  if (activeCount === 0) {
    writeAggregationStats(stats, {
      effectiveStrategy: "raw",
      path: "raw",
      inputCount: count,
      activeCount: 0,
      gridNodeCount: 0,
      compressionRatio: 0,
      rawMix: 1,
      gridMix: 0,
    })

    return 0
  }

  const layout = getContinuousDenseLayout(bounds, cellSize, activeCount)
  let path: "dense" | "sparse" = "dense"
  let gridNodeCount =
    layout && bounds
      ? accumulateContinuousDense(data, count, cellSize, scratch, layout)
      : -1

  if (gridNodeCount < 0) {
    path = "sparse"
    gridNodeCount = accumulateContinuousSparse(
      data,
      count,
      activeCount,
      cellSize,
      scratch,
    )
  }

  if (gridNodeCount < 0) {
    const rawCount = copyRawPoints(data, count, out)

    writeAggregationStats(stats, {
      effectiveStrategy: "raw",
      path: "raw",
      inputCount: count,
      activeCount,
      gridNodeCount: 0,
      compressionRatio: 1,
      rawMix: 1,
      gridMix: 0,
    })

    return rawCount
  }

  const compressionRatio = gridNodeCount / activeCount
  const blendProgress = Math.min(
    1,
    Math.max(
      0,
      (compressionRatio - CONTINUOUS_RAW_BLEND_START) /
        (1 - CONTINUOUS_RAW_BLEND_START),
    ),
  )
  const compressionRawMix =
    blendProgress * blendProgress * (3 - 2 * blendProgress)
  const countRawMix = Math.min(1, Math.max(0, minimumRawMix))
  let rawMix = 1 - (1 - compressionRawMix) * (1 - countRawMix)

  if (rawMix < CONTINUOUS_COMPONENT_EPSILON) {
    rawMix = 0
  } else if (1 - rawMix < CONTINUOUS_COMPONENT_EPSILON) {
    rawMix = 1
  }

  if (rawMix === 1) {
    const rawCount = copyRawPoints(data, count, out)

    writeAggregationStats(stats, {
      effectiveStrategy: "raw",
      path,
      inputCount: count,
      activeCount,
      gridNodeCount,
      compressionRatio,
      rawMix: 1,
      gridMix: 0,
    })

    return rawCount
  }
  const includeRaw = rawMix > 0
  const outCount = gridNodeCount + (includeRaw ? activeCount : 0)

  if (outCount > Math.floor(out.length / 3)) {
    const rawCount = copyRawPoints(data, count, out)

    writeAggregationStats(stats, {
      effectiveStrategy: "raw",
      path: "raw",
      inputCount: count,
      activeCount,
      gridNodeCount,
      compressionRatio,
      rawMix: 1,
      gridMix: 0,
    })

    return rawCount
  }

  let outputIndex = 0
  const gridMix = 1 - rawMix
  const inPlace = sharesBackingStart(data, out)

  if (includeRaw && inPlace) {
    let rawIndex = activeCount - 1

    for (let index = count - 1; index >= 0; index--) {
      const inputOffset = index * 3
      const weight = data[inputOffset + 2]!

      if (weight === 0) continue
      const outputOffset = (gridNodeCount + rawIndex) * 3
      const outputWeight = weight * rawMix

      out[outputOffset] = data[inputOffset]!
      out[outputOffset + 1] = data[inputOffset + 1]!
      out[outputOffset + 2] = assertFiniteAggregationValue(
        outputWeight,
        "continuous weight",
      )
      rawIndex--
    }
  }

  for (let node = 0; node < gridNodeCount; node++) {
    const hashOrGridIndex =
      path === "dense" ? scratch.denseSlot[node]! : scratch.pointNext[node]!
    const weight =
      path === "dense"
        ? scratch.denseSum[hashOrGridIndex]!
        : scratch.continuousWeight[node]!

    if (weight === 0) continue

    const offset = outputIndex * 3
    let cellX: number
    let cellY: number

    if (path === "dense") {
      const row = Math.floor(hashOrGridIndex / layout!.columns)
      const column = hashOrGridIndex - row * layout!.columns

      cellX = layout!.minCellX + column
      cellY = layout!.minCellY + row
    } else {
      cellX = scratch.cellX[hashOrGridIndex]!
      cellY = scratch.cellY[hashOrGridIndex]!
    }

    out[offset] = assertFiniteAggregationValue(
      (cellX + 0.5) * cellSize,
      "continuous x",
    )
    out[offset + 1] = assertFiniteAggregationValue(
      (cellY + 0.5) * cellSize,
      "continuous y",
    )
    out[offset + 2] = assertFiniteAggregationValue(
      weight * gridMix,
      "continuous weight",
    )
    outputIndex++
  }

  if (includeRaw && !inPlace) {
    for (let index = 0; index < count; index++) {
      const inputOffset = index * 3
      const weight = data[inputOffset + 2]!

      if (weight === 0) continue
      const outputOffset = outputIndex * 3
      const outputWeight = weight * rawMix

      out[outputOffset] = data[inputOffset]!
      out[outputOffset + 1] = data[inputOffset + 1]!
      out[outputOffset + 2] = assertFiniteAggregationValue(
        outputWeight,
        "continuous weight",
      )
      outputIndex++
    }
  }

  writeAggregationStats(stats, {
    effectiveStrategy: includeRaw ? "blend" : "grid",
    path,
    inputCount: count,
    activeCount,
    gridNodeCount,
    compressionRatio,
    rawMix,
    gridMix,
  })

  return outputIndex
}

function countPositiveWeights(data: Float32Array, count: number): number {
  let activeCount = 0

  for (let index = 0; index < count; index++) {
    if (data[index * 3 + 2]! > 0) activeCount++
  }

  return activeCount
}

function writeAggregationStats(
  target: AggregationStats | undefined,
  value: AggregationStats,
): void {
  if (target) Object.assign(target, value)
}

function accumulateContinuousDense(
  data: Float32Array,
  count: number,
  cellSize: number,
  scratch: AggregationScratch,
  layout: DenseLayout,
): number {
  ensureDenseCapacity(scratch, layout.cells)

  const generation = nextDenseGeneration(scratch)
  const invCell = 1 / cellSize
  let gridNodeCount = 0

  for (let index = 0; index < count; index++) {
    const offset = index * 3
    const weight = data[offset + 2]!

    if (weight === 0) continue
    const continuousX = data[offset]! * invCell - 0.5
    const continuousY = data[offset + 1]! * invCell - 0.5
    const cellX = Math.floor(continuousX)
    const cellY = Math.floor(continuousY)
    const gridX = cellX - layout.minCellX
    const gridY = cellY - layout.minCellY

    if (
      gridX < 0 ||
      gridX + 1 >= layout.columns ||
      gridY < 0 ||
      gridY + 1 >= layout.rows
    ) {
      return -1
    }

    const fractionX = continuousX - cellX
    const fractionY = continuousY - cellY
    const topLeft = gridY * layout.columns + gridX

    gridNodeCount = addDenseContinuousWeight(
      scratch,
      generation,
      topLeft,
      weight * (1 - fractionX) * (1 - fractionY),
      gridNodeCount,
    )
    gridNodeCount = addDenseContinuousWeight(
      scratch,
      generation,
      topLeft + 1,
      weight * fractionX * (1 - fractionY),
      gridNodeCount,
    )
    gridNodeCount = addDenseContinuousWeight(
      scratch,
      generation,
      topLeft + layout.columns,
      weight * (1 - fractionX) * fractionY,
      gridNodeCount,
    )
    gridNodeCount = addDenseContinuousWeight(
      scratch,
      generation,
      topLeft + layout.columns + 1,
      weight * fractionX * fractionY,
      gridNodeCount,
    )
  }

  return gridNodeCount
}

function addDenseContinuousWeight(
  scratch: AggregationScratch,
  generation: number,
  index: number,
  contribution: number,
  gridNodeCount: number,
): number {
  if (contribution <= 0 || Math.fround(contribution) === 0) {
    return gridNodeCount
  }

  if (scratch.denseStamp[index] !== generation) {
    scratch.denseStamp[index] = generation
    scratch.denseSum[index] = contribution
    scratch.denseSlot[gridNodeCount] = index

    return gridNodeCount + 1
  }

  scratch.denseSum[index] = assertFiniteAggregationValue(
    scratch.denseSum[index]! + contribution,
    "continuous weight",
  )

  return gridNodeCount
}

function accumulateContinuousSparse(
  data: Float32Array,
  count: number,
  activeCount: number,
  cellSize: number,
  scratch: AggregationScratch,
): number {
  ensureScratchCapacity(scratch, activeCount)
  ensureContinuousCapacity(scratch, activeCount)

  const generation = nextScratchGeneration(scratch)
  const mask = scratch.slot.length - 1
  const invCell = 1 / cellSize
  let gridNodeCount = 0

  for (let index = 0; index < count; index++) {
    const offset = index * 3
    const weight = data[offset + 2]!

    if (weight === 0) continue
    const continuousX = data[offset]! * invCell - 0.5
    const continuousY = data[offset + 1]! * invCell - 0.5

    if (!Number.isFinite(continuousX) || !Number.isFinite(continuousY)) {
      return -1
    }
    const cellX = Math.floor(continuousX)
    const cellY = Math.floor(continuousY)
    const fractionX = continuousX - cellX
    const fractionY = continuousY - cellY
    const contributions = [
      weight * (1 - fractionX) * (1 - fractionY),
      weight * fractionX * (1 - fractionY),
      weight * (1 - fractionX) * fractionY,
      weight * fractionX * fractionY,
    ] as const
    const nodeX = [cellX, cellX + 1, cellX, cellX + 1] as const
    const nodeY = [cellY, cellY, cellY + 1, cellY + 1] as const

    for (let node = 0; node < 4; node++) {
      const contribution = contributions[node]!

      if (contribution <= 0 || Math.fround(contribution) === 0) continue
      let hashIndex = hashCell(nodeX[node]!, nodeY[node]!) & mask

      while (
        scratch.stamp[hashIndex] === generation &&
        (scratch.cellX[hashIndex] !== nodeX[node] ||
          scratch.cellY[hashIndex] !== nodeY[node])
      ) {
        hashIndex = (hashIndex + 1) & mask
      }

      if (scratch.stamp[hashIndex] !== generation) {
        if (gridNodeCount >= activeCount) return -1
        scratch.stamp[hashIndex] = generation
        scratch.cellX[hashIndex] = nodeX[node]!
        scratch.cellY[hashIndex] = nodeY[node]!
        scratch.slot[hashIndex] = gridNodeCount
        scratch.pointNext[gridNodeCount] = hashIndex
        scratch.continuousWeight[gridNodeCount] = contribution
        gridNodeCount++
      } else {
        const outputIndex = scratch.slot[hashIndex]!

        scratch.continuousWeight[outputIndex] =
          scratch.continuousWeight[outputIndex]! + contribution
      }
    }
  }

  return gridNodeCount
}

function ensureContinuousCapacity(
  scratch: AggregationScratch,
  count: number,
): void {
  if (scratch.continuousWeight.length < count) {
    scratch.continuousWeight = new Float64Array(nextPowerOfTwo(count))
  }
  if (scratch.pointNext.length < count) {
    scratch.pointNext = new Int32Array(nextPowerOfTwo(count))
  }
}

function sharesBackingStart(data: Float32Array, out: Float32Array): boolean {
  return data.buffer === out.buffer && data.byteOffset === out.byteOffset
}

function assertFiniteAggregationValue(value: number, label: string): number {
  const encoded = Math.fround(value)

  if (!Number.isFinite(encoded)) {
    throw new RangeError(`${label} exceeds Float32 range`)
  }

  return encoded
}

function pointsFitDenseLayout(
  data: Float32Array,
  count: number,
  cellSize: number,
  layout: DenseLayout,
): boolean {
  const invCell = 1 / cellSize

  for (let index = 0; index < count; index++) {
    const offset = index * 3
    const gridX = Math.floor(data[offset]! * invCell) - layout.minCellX
    const gridY = Math.floor(data[offset + 1]! * invCell) - layout.minCellY

    if (
      gridX < 0 ||
      gridX >= layout.columns ||
      gridY < 0 ||
      gridY >= layout.rows
    ) {
      return false
    }
  }

  return true
}

function copyRawPoints(
  data: Float32Array,
  count: number,
  out: Float32Array,
): number {
  let outputIndex = 0

  for (let index = 0; index < count; index++) {
    const inputOffset = index * 3

    if (data[inputOffset + 2] === 0) continue
    const outputOffset = outputIndex * 3

    out[outputOffset] = data[inputOffset]!
    out[outputOffset + 1] = data[inputOffset + 1]!
    out[outputOffset + 2] = data[inputOffset + 2]!
    outputIndex++
  }

  return outputIndex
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

    if (w === 0) continue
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

      out[outOffset] = x
      out[outOffset + 1] = y
      out[outOffset + 2] = w
      outCount++
    } else {
      const outOffset = (encodedSlot - 1) * 3

      mergeCentroid(out, outOffset, x, y, w)
    }
  }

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

    if (w === 0) continue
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

      out[outOffset] = x
      out[outOffset + 1] = y
      out[outOffset + 2] = w
      outCount++
    } else {
      const outOffset = slot[index]! * 3

      mergeCentroid(out, outOffset, x, y, w)
    }
  }

  return outCount
}

function mergeCentroid(
  out: Float32Array,
  offset: number,
  x: number,
  y: number,
  weight: number,
): void {
  const previousWeight = out[offset + 2]!
  const nextWeight = previousWeight + weight

  if (!Number.isFinite(Math.fround(nextWeight))) {
    throw new RangeError("aggregated weight exceeds Float32 range")
  }
  const ratio = weight / nextWeight
  const nextX = out[offset]! + (x - out[offset]!) * ratio
  const nextY = out[offset + 1]! + (y - out[offset + 1]!) * ratio

  if (
    !Number.isFinite(Math.fround(nextX)) ||
    !Number.isFinite(Math.fround(nextY))
  ) {
    throw new RangeError("aggregated centroid exceeds Float32 range")
  }

  out[offset] = nextX
  out[offset + 1] = nextY
  out[offset + 2] = nextWeight
}

const ESTIMATE_CELL_DIVISOR = 4
const ESTIMATE_CANDIDATE_LIMIT = 8
const ESTIMATE_MODE_ITERATIONS = 6
const ESTIMATE_MODE_EPSILON_SQUARED = 1e-8

/**
 * CPU-side estimate of the peak splat density. The mathematical field is
 * Σ wᵢ·K(dist/radius), where K(t) = max(0, 1 - t^2)^2. Float16 mode adds a
 * final source-order pass over the strongest pixel neighborhoods to model
 * the precision steps of the accumulation texture sampled by the colorizer.
 *
 * Points first merge into weighted centroids at radius/4 to bound the work.
 * A radius-sized spatial hash then evaluates the shader kernel from the real
 * centroid coordinates. The strongest candidates receive a compact
 * mean-shift refinement, which recovers peaks between splat centers while
 * keeping the mathematical estimator translation-invariant and
 * allocation-free after its scratch buffers have grown.
 */
export function estimateMaxIntensity(
  data: Float32Array,
  count: number,
  radius: number,
  scratch: AggregationScratch,
  bounds?: AggregationBounds,
  precision: IntensityEstimatePrecision = "float32",
  resolutionScale = 1,
  weightScale = 1,
): number {
  if (count === 0) return 1

  const safeRadius = Math.max(1e-6, radius)
  const safeResolutionScale = Math.max(1e-6, resolutionScale)

  ensureEstimateCapacity(scratch, count)
  const estimateCount = aggregatePoints(
    data,
    count,
    safeRadius / ESTIMATE_CELL_DIVISOR,
    scratch.estimateData,
    scratch,
    bounds,
  )

  return estimateCentroidPeak(
    scratch.estimateData,
    estimateCount,
    safeRadius,
    scratch,
    precision,
    data,
    count,
    safeResolutionScale,
    Math.max(Number.MIN_VALUE, weightScale),
  )
}

export function estimateRenderedMaxIntensity(
  data: Float32Array,
  count: number,
  radius: number,
  scratch: AggregationScratch,
  bounds: AggregationBounds | undefined,
  format: AccumulationEstimateFormat,
  resolutionScale = 1,
): number {
  let totalWeight = 0
  let minWeight = Number.POSITIVE_INFINITY

  for (let offset = 2; offset < count * 3; offset += 3) {
    const weight = data[offset]!

    if (weight <= 0) continue
    totalWeight += weight
    minWeight = Math.min(minWeight, weight)
  }
  if (!Number.isFinite(minWeight)) minWeight = 0

  if (format === "r32float") {
    return estimateMaxIntensity(
      data,
      count,
      radius,
      scratch,
      bounds,
      "float32",
      resolutionScale,
    )
  }

  if (format === "r16float") {
    const weightScale = accumulationWeightScale(
      format,
      totalWeight,
      minWeight,
      Math.max(1e-6, totalWeight),
    )

    return estimateMaxIntensity(
      data,
      count,
      radius,
      scratch,
      bounds,
      "float16",
      resolutionScale,
      weightScale,
    )
  }

  const mathematicalPeak = estimateMaxIntensity(
    data,
    count,
    radius,
    scratch,
    bounds,
  )
  const weightScale = accumulationWeightScale(
    format,
    totalWeight,
    minWeight,
    mathematicalPeak,
  )

  return estimateMaxIntensity(
    data,
    count,
    radius,
    scratch,
    bounds,
    "unorm8",
    resolutionScale,
    weightScale,
  )
}

function ensureEstimateCapacity(
  scratch: AggregationScratch,
  count: number,
): void {
  if (scratch.estimateData.length < count * 3) {
    scratch.estimateData = new Float32Array(nextPowerOfTwo(count) * 3)
  }
  if (scratch.pointNext.length < count) {
    scratch.pointNext = new Int32Array(nextPowerOfTwo(count))
  }
}

function estimateCentroidPeak(
  data: Float32Array,
  count: number,
  radius: number,
  scratch: AggregationScratch,
  precision: IntensityEstimatePrecision,
  sourceData: Float32Array,
  sourceCount: number,
  resolutionScale: number,
  weightScale: number,
): number {
  ensureScratchCapacity(scratch, count)
  ensureEstimateCapacity(scratch, count)

  const { cellX, cellY, slot, stamp, pointNext } = scratch
  const mask = stamp.length - 1
  const generation = nextScratchGeneration(scratch)
  const inverseRadius = 1 / radius

  for (let i = 0; i < count; i++) {
    const offset = i * 3
    const cx = Math.floor(data[offset]! * inverseRadius)
    const cy = Math.floor(data[offset + 1]! * inverseRadius)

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
      slot[index] = -1
    }
    pointNext[i] = slot[index]!
    slot[index] = i
  }

  const candidateIndex = scratch.candidateIndex
  const candidateValue = scratch.candidateValue

  candidateIndex.fill(-1)
  candidateValue.fill(Number.NEGATIVE_INFINITY)

  let candidateCount = 0
  let max = 0
  let encodedMax = 0

  for (let pointIndex = 0; pointIndex < count; pointIndex++) {
    const offset = pointIndex * 3
    const density = sampleDensity(
      data[offset]!,
      data[offset + 1]!,
      data,
      radius,
      inverseRadius,
      scratch,
      generation,
      mask,
    )

    if (density > max) max = density
    candidateCount = insertPeakCandidate(
      pointIndex,
      density,
      candidateIndex,
      candidateValue,
      candidateCount,
    )
  }

  for (let candidate = 0; candidate < candidateCount; candidate++) {
    const pointIndex = candidateIndex[candidate]!
    const offset = pointIndex * 3
    let x = data[offset]!
    let y = data[offset + 1]!

    for (let iteration = 0; iteration < ESTIMATE_MODE_ITERATIONS; iteration++) {
      sampleDensity(
        x,
        y,
        data,
        radius,
        inverseRadius,
        scratch,
        generation,
        mask,
        true,
      )

      const denominator = scratch.mode[1]!

      if (denominator <= 0) break

      const nextX = scratch.mode[2]! / denominator
      const nextY = scratch.mode[3]! / denominator
      const deltaX = nextX - x
      const deltaY = nextY - y

      x = nextX
      y = nextY
      if (deltaX * deltaX + deltaY * deltaY <= ESTIMATE_MODE_EPSILON_SQUARED) {
        break
      }
    }

    const density = sampleDensity(
      x,
      y,
      data,
      radius,
      inverseRadius,
      scratch,
      generation,
      mask,
    )

    if (density > max) max = density
    if (precision !== "float32") {
      const samplePixelNeighborhood =
        precision === "float16"
          ? sampleFloat16PixelNeighborhood
          : sampleUnorm8PixelNeighborhood

      encodedMax = Math.max(
        encodedMax,
        samplePixelNeighborhood(
          x,
          y,
          sourceData,
          sourceCount,
          radius,
          resolutionScale,
          weightScale,
        ),
      )
    }
  }

  return precision === "float32" ? max : encodedMax
}

function sampleFloat16PixelNeighborhood(
  x: number,
  y: number,
  data: Float32Array,
  count: number,
  radius: number,
  resolutionScale: number,
  weightScale: number,
): number {
  const scaledX = x * resolutionScale - 0.5
  const scaledY = y * resolutionScale - 0.5
  const baseX = Math.floor(scaledX)
  const baseY = Math.floor(scaledY)
  let max = 0

  for (let offsetX = 0; offsetX <= 1; offsetX++) {
    const sampleX = (baseX + offsetX + 0.5) / resolutionScale

    for (let offsetY = 0; offsetY <= 1; offsetY++) {
      const sampleY = (baseY + offsetY + 0.5) / resolutionScale
      const density = sampleFloat16Density(
        sampleX,
        sampleY,
        data,
        count,
        radius,
        weightScale,
      )

      if (density > max) max = density
    }
  }

  return max
}

/**
 * Fixed-function blending into r16float loses fractional additions at
 * each binary16 precision step. Positive density accumulation on current
 * WebGL/WebGPU implementations follows truncation toward zero closely, so
 * reproducing that conversion after every source splat predicts the field
 * that the color pass actually samples.
 */
function sampleFloat16Density(
  x: number,
  y: number,
  data: Float32Array,
  count: number,
  radius: number,
  weightScale: number,
): number {
  const inverseRadiusSquared = 1 / (radius * radius)
  let density = 0

  for (let pointIndex = 0; pointIndex < count; pointIndex++) {
    const offset = pointIndex * 3
    const dx = x - data[offset]!
    const dy = y - data[offset + 1]!
    const normalizedSquared = (dx * dx + dy * dy) * inverseRadiusSquared

    if (normalizedSquared >= 1) continue

    const kernel = 1 - normalizedSquared
    const contribution = data[offset + 2]! * kernel * kernel * weightScale

    density = truncateFloat16(density + contribution)
  }

  return density / weightScale
}

function sampleUnorm8PixelNeighborhood(
  x: number,
  y: number,
  data: Float32Array,
  count: number,
  radius: number,
  resolutionScale: number,
  weightScale: number,
): number {
  const scaledX = x * resolutionScale - 0.5
  const scaledY = y * resolutionScale - 0.5
  const baseX = Math.floor(scaledX)
  const baseY = Math.floor(scaledY)
  let max = 0

  for (let offsetX = 0; offsetX <= 1; offsetX++) {
    const sampleX = (baseX + offsetX + 0.5) / resolutionScale

    for (let offsetY = 0; offsetY <= 1; offsetY++) {
      const sampleY = (baseY + offsetY + 0.5) / resolutionScale
      const density = sampleUnorm8Density(
        sampleX,
        sampleY,
        data,
        count,
        radius,
        weightScale,
      )

      if (density > max) max = density
    }
  }

  return max
}

function sampleUnorm8Density(
  x: number,
  y: number,
  data: Float32Array,
  count: number,
  radius: number,
  weightScale: number,
): number {
  const inverseRadiusSquared = 1 / (radius * radius)
  let density = 0

  for (let pointIndex = 0; pointIndex < count; pointIndex++) {
    const offset = pointIndex * 3
    const dx = x - data[offset]!
    const dy = y - data[offset + 1]!
    const normalizedSquared = (dx * dx + dy * dy) * inverseRadiusSquared

    if (normalizedSquared >= 1) continue

    const kernel = 1 - normalizedSquared
    const contribution = data[offset + 2]! * kernel * kernel * weightScale

    density = quantizeUnorm8(density + contribution)
  }

  return density / weightScale
}

function quantizeUnorm8(value: number): number {
  const clamped = Math.min(1, Math.max(0, value))

  return Math.floor(clamped * 255 + 1e-12) / 255
}

function truncateFloat16(value: number): number {
  if (value === 0 || !Number.isFinite(value)) return value

  const sign = Math.sign(value)
  const magnitude = Math.abs(value)

  if (magnitude > 65_504) return sign * Number.POSITIVE_INFINITY

  const step =
    magnitude < 2 ** -14
      ? 2 ** -24
      : 2 ** (Math.floor(Math.log2(magnitude)) - 10)

  return sign * Math.floor(magnitude / step) * step
}

function insertPeakCandidate(
  pointIndex: number,
  value: number,
  candidateIndex: Int32Array,
  candidateValue: Float64Array,
  count: number,
): number {
  if (
    count === ESTIMATE_CANDIDATE_LIMIT &&
    value <= candidateValue[count - 1]!
  ) {
    return count
  }

  const nextCount = Math.min(count + 1, ESTIMATE_CANDIDATE_LIMIT)
  let insertAt = Math.min(count, ESTIMATE_CANDIDATE_LIMIT - 1)

  while (insertAt > 0 && value > candidateValue[insertAt - 1]!) {
    if (insertAt < ESTIMATE_CANDIDATE_LIMIT) {
      candidateIndex[insertAt] = candidateIndex[insertAt - 1]!
      candidateValue[insertAt] = candidateValue[insertAt - 1]!
    }
    insertAt--
  }

  candidateIndex[insertAt] = pointIndex
  candidateValue[insertAt] = value

  return nextCount
}

function sampleDensity(
  x: number,
  y: number,
  data: Float32Array,
  radius: number,
  inverseRadius: number,
  scratch: AggregationScratch,
  generation: number,
  mask: number,
  collectMode = false,
): number {
  const { cellX, cellY, slot, stamp, pointNext, mode } = scratch
  const centerX = Math.floor(x * inverseRadius)
  const centerY = Math.floor(y * inverseRadius)
  const inverseRadiusSquared = inverseRadius * inverseRadius
  let density = 0
  let denominator = 0
  let weightedX = 0
  let weightedY = 0

  for (let deltaX = -1; deltaX <= 1; deltaX++) {
    const neighborX = centerX + deltaX

    for (let deltaY = -1; deltaY <= 1; deltaY++) {
      const neighborY = centerY + deltaY
      let probe = hashCell(neighborX, neighborY) & mask

      while (stamp[probe] === generation) {
        if (cellX[probe] === neighborX && cellY[probe] === neighborY) {
          for (
            let pointIndex = slot[probe]!;
            pointIndex >= 0;
            pointIndex = pointNext[pointIndex]!
          ) {
            const offset = pointIndex * 3
            const pointX = data[offset]!
            const pointY = data[offset + 1]!
            const dx = x - pointX
            const dy = y - pointY
            const normalizedSquared = (dx * dx + dy * dy) * inverseRadiusSquared

            if (normalizedSquared >= 1) continue

            const weight = data[offset + 2]!
            const kernel = 1 - normalizedSquared

            density += weight * kernel * kernel
            if (collectMode) {
              const coefficient = weight * kernel

              denominator += coefficient
              weightedX += coefficient * pointX
              weightedY += coefficient * pointY
            }
          }
          break
        }

        probe = (probe + 1) & mask
      }
    }
  }

  mode[0] = density
  mode[1] = denominator
  mode[2] = weightedX
  mode[3] = weightedY

  return density
}
