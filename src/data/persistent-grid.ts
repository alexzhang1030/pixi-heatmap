import type { HeatmapPoint } from "../types"

const FLOATS_PER_POINT = 3
const MAX_GRID_NODES = 4 * 1024 * 1024

export interface PersistentGridOptions {
  width: number
  height: number
  cellSize: number
}

export interface PersistentGridDelta {
  data: Float32Array
  count: number
  dirtyMin: number
  dirtyMax: number
}

function assertPositiveFinite(name: string, value: number): void {
  if (!Number.isFinite(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive finite number`)
  }
}

function assertCoordinate(name: "x" | "y", value: number): void {
  if (!Number.isFinite(value) || !Number.isFinite(Math.fround(value))) {
    throw new RangeError(`${name} must be representable as Float32`)
  }
}

function assertWeight(value: number): void {
  if (
    !Number.isFinite(value) ||
    value < 0 ||
    !Number.isFinite(Math.fround(value))
  ) {
    throw new RangeError(
      "point weight must be a non-negative finite Float32 value",
    )
  }
}

function assertEncodedCoordinate(name: "x" | "y", value: number): void {
  // Float32Array has already applied Float32 encoding. A finite check covers
  // NaN and overflowed Infinity without another Math.fround per record.
  if (!Number.isFinite(value)) {
    throw new RangeError(`${name} must be representable as Float32`)
  }
}

function assertEncodedWeight(value: number): void {
  // The source array already guarantees Float32 representation.
  if (!Number.isFinite(value) || value < 0) {
    throw new RangeError(
      "point weight must be a non-negative finite Float32 value",
    )
  }
}

function assertCount(source: Float32Array, count: number): void {
  if (
    !Number.isSafeInteger(count) ||
    count < 0 ||
    count * FLOATS_PER_POINT > source.length
  ) {
    throw new RangeError(
      "count must be a non-negative integer within the source length",
    )
  }
}

/**
 * Fixed-capacity Cloud-in-Cell accumulator for large append-only fields.
 *
 * Every accepted point contributes to four adjacent grid nodes. Node weights
 * persist across batches, while `flushDelta()` exposes only the encoded weight
 * added since its previous call. Retained memory depends on layer bounds and
 * cell size, independent of the number of ingested points.
 */
export class PersistentGridAccumulator {
  readonly width: number
  readonly height: number
  readonly cellSize: number
  readonly capacity: number
  readonly data: Float32Array

  count = 0
  pointCount = 0
  totalWeight = 0
  minWeight = 0
  maxWeight = 0
  geometricMeanWeight = 0

  private readonly _minCellX: number
  private readonly _minCellY: number
  private readonly _columns: number
  private readonly _weights: Float64Array
  private readonly _flushedWeights: Float32Array
  private readonly _outputSlot: Int32Array
  private readonly _touched: Int32Array
  private readonly _touchedFlag: Uint8Array
  private readonly _batchWeights: Float64Array
  private readonly _batchTouched: Int32Array
  private readonly _batchTouchedFlag: Uint8Array
  private readonly _deltaData: Float32Array
  private readonly _delta: PersistentGridDelta
  private _touchedCount = 0
  private _batchTouchedCount = 0

  constructor(options: PersistentGridOptions) {
    const { width, height, cellSize } = options

    assertPositiveFinite("width", width)
    assertPositiveFinite("height", height)
    assertPositiveFinite("cellSize", cellSize)

    const minCellX = Math.floor(-0.5)
    const minCellY = Math.floor(-0.5)
    const maxCellX = Math.floor(width / cellSize - 0.5) + 1
    const maxCellY = Math.floor(height / cellSize - 0.5) + 1
    const columns = maxCellX - minCellX + 1
    const rows = maxCellY - minCellY + 1
    const capacity = columns * rows

    if (
      !Number.isSafeInteger(capacity) ||
      capacity <= 0 ||
      capacity > MAX_GRID_NODES
    ) {
      throw new RangeError(
        `persistent aggregation grid must contain at most ${MAX_GRID_NODES} nodes`,
      )
    }

    this.width = width
    this.height = height
    this.cellSize = cellSize
    this.capacity = capacity
    this._minCellX = minCellX
    this._minCellY = minCellY
    this._columns = columns
    this._weights = new Float64Array(capacity)
    this._flushedWeights = new Float32Array(capacity)
    this._outputSlot = new Int32Array(capacity)
    this._touched = new Int32Array(capacity)
    this._touchedFlag = new Uint8Array(capacity)
    this._batchWeights = new Float64Array(capacity)
    this._batchTouched = new Int32Array(capacity)
    this._batchTouchedFlag = new Uint8Array(capacity)
    this.data = new Float32Array(capacity * FLOATS_PER_POINT)
    this._deltaData = new Float32Array(capacity * FLOATS_PER_POINT)
    this._delta = {
      data: this._deltaData,
      count: 0,
      dirtyMin: -1,
      dirtyMax: -1,
    }
  }

  get dirty(): boolean {
    return this._touchedCount > 0
  }

  get memoryBytes(): number {
    return (
      this.data.byteLength +
      this._deltaData.byteLength +
      this._weights.byteLength +
      this._flushedWeights.byteLength +
      this._outputSlot.byteLength +
      this._touched.byteLength +
      this._touchedFlag.byteLength +
      this._batchWeights.byteLength +
      this._batchTouched.byteLength +
      this._batchTouchedFlag.byteLength
    )
  }

  addRaw(
    source: Float32Array,
    count: number = Math.floor(source.length / FLOATS_PER_POINT),
  ): void {
    assertCount(source, count)

    let acceptedCount = 0
    let batchWeight = 0

    try {
      for (let index = 0; index < count; index++) {
        const offset = index * FLOATS_PER_POINT
        const x = source[offset]!
        const y = source[offset + 1]!
        const weight = source[offset + 2]!

        assertEncodedCoordinate("x", x)
        assertEncodedCoordinate("y", y)
        assertEncodedWeight(weight)
        if (weight === 0 || !this._contains(x, y)) continue
        acceptedCount++
        batchWeight += weight
        this._accumulateBatch(x, y, weight)
      }
      this._assertBatchTotals(acceptedCount, batchWeight)
    } catch (error) {
      this._discardBatch()

      throw error
    }
    this._commitBatch(acceptedCount, batchWeight, false)
  }

  setRaw(
    source: Float32Array,
    count: number = Math.floor(source.length / FLOATS_PER_POINT),
  ): void {
    assertCount(source, count)

    let acceptedCount = 0
    let batchWeight = 0

    try {
      for (let index = 0; index < count; index++) {
        const offset = index * FLOATS_PER_POINT
        const x = source[offset]!
        const y = source[offset + 1]!
        const weight = source[offset + 2]!

        assertEncodedCoordinate("x", x)
        assertEncodedCoordinate("y", y)
        assertEncodedWeight(weight)
        if (weight === 0 || !this._contains(x, y)) continue
        acceptedCount++
        batchWeight += weight
        this._accumulateBatch(x, y, weight)
      }
      this._assertReplacementTotals(acceptedCount, batchWeight)
    } catch (error) {
      this._discardBatch()

      throw error
    }
    this._commitBatch(acceptedCount, batchWeight, true)
  }

  addPoints(points: readonly HeatmapPoint[]): void {
    let acceptedCount = 0
    let batchWeight = 0

    try {
      for (const point of points) {
        const weight = point.value ?? 1

        assertCoordinate("x", point.x)
        assertCoordinate("y", point.y)
        assertWeight(weight)
        if (weight === 0 || !this._contains(point.x, point.y)) continue
        acceptedCount++
        batchWeight += weight
        this._accumulateBatch(point.x, point.y, weight)
      }
      this._assertBatchTotals(acceptedCount, batchWeight)
    } catch (error) {
      this._discardBatch()

      throw error
    }
    this._commitBatch(acceptedCount, batchWeight, false)
  }

  setPoints(points: readonly HeatmapPoint[]): void {
    let acceptedCount = 0
    let batchWeight = 0

    try {
      for (const point of points) {
        const weight = point.value ?? 1

        assertCoordinate("x", point.x)
        assertCoordinate("y", point.y)
        assertWeight(weight)
        if (weight === 0 || !this._contains(point.x, point.y)) continue
        acceptedCount++
        batchWeight += weight
        this._accumulateBatch(point.x, point.y, weight)
      }
      this._assertReplacementTotals(acceptedCount, batchWeight)
    } catch (error) {
      this._discardBatch()

      throw error
    }
    this._commitBatch(acceptedCount, batchWeight, true)
  }

  flushDelta(): PersistentGridDelta {
    let deltaCount = 0
    let dirtyMin = Number.POSITIVE_INFINITY
    let dirtyMax = -1

    for (let index = 0; index < this._touchedCount; index++) {
      const denseIndex = this._touched[index]!
      const outputIndex = this._outputSlot[denseIndex]! - 1
      const encodedWeight = Math.fround(this._weights[denseIndex]!)
      const encodedDelta = encodedWeight - this._flushedWeights[denseIndex]!

      this._touchedFlag[denseIndex] = 0
      if (encodedDelta <= 0) continue

      const sourceOffset = outputIndex * FLOATS_PER_POINT
      const targetOffset = deltaCount * FLOATS_PER_POINT

      this.data[sourceOffset + 2] = encodedWeight
      this._flushedWeights[denseIndex] = encodedWeight
      this._deltaData[targetOffset] = this.data[sourceOffset]!
      this._deltaData[targetOffset + 1] = this.data[sourceOffset + 1]!
      this._deltaData[targetOffset + 2] = encodedDelta
      dirtyMin = Math.min(dirtyMin, outputIndex)
      dirtyMax = Math.max(dirtyMax, outputIndex)
      deltaCount++
    }

    this._touchedCount = 0
    this._refreshWeightStats()
    this._delta.count = deltaCount
    this._delta.dirtyMin = Number.isFinite(dirtyMin) ? dirtyMin : -1
    this._delta.dirtyMax = dirtyMax

    return this._delta
  }

  clear(): void {
    this._discardBatch()
    this._resetMaster()
  }

  private _resetMaster(): void {
    this._weights.fill(0)
    this._flushedWeights.fill(0)
    this._outputSlot.fill(0)
    this._touchedFlag.fill(0)
    this.count = 0
    this.pointCount = 0
    this.totalWeight = 0
    this.minWeight = 0
    this.maxWeight = 0
    this.geometricMeanWeight = 0
    this._touchedCount = 0
    this._delta.count = 0
    this._delta.dirtyMin = -1
    this._delta.dirtyMax = -1
  }

  private _contains(x: number, y: number): boolean {
    return x >= 0 && x <= this.width && y >= 0 && y <= this.height
  }

  private _assertBatchTotals(count: number, weight: number): void {
    if (!Number.isSafeInteger(this.pointCount + count)) {
      throw new RangeError("point count exceeds the safe integer range")
    }
    if (!Number.isFinite(Math.fround(this.totalWeight + weight))) {
      throw new RangeError("total point weight exceeds the Float32 range")
    }
  }

  private _assertReplacementTotals(count: number, weight: number): void {
    if (!Number.isSafeInteger(count) || !Number.isFinite(Math.fround(weight))) {
      throw new RangeError(
        "replacement totals exceed the supported numeric range",
      )
    }
  }

  private _accumulateBatch(x: number, y: number, weight: number): void {
    const continuousX = x / this.cellSize - 0.5
    const continuousY = y / this.cellSize - 0.5
    const cellX = Math.floor(continuousX)
    const cellY = Math.floor(continuousY)
    const fractionX = continuousX - cellX
    const fractionY = continuousY - cellY
    const gridX = cellX - this._minCellX
    const gridY = cellY - this._minCellY
    const topLeft = gridY * this._columns + gridX

    this._addBatchWeight(topLeft, weight * (1 - fractionX) * (1 - fractionY))
    this._addBatchWeight(topLeft + 1, weight * fractionX * (1 - fractionY))
    this._addBatchWeight(
      topLeft + this._columns,
      weight * (1 - fractionX) * fractionY,
    )
    this._addBatchWeight(
      topLeft + this._columns + 1,
      weight * fractionX * fractionY,
    )
  }

  private _addBatchWeight(denseIndex: number, contribution: number): void {
    if (contribution <= 0) return

    if (this._batchTouchedFlag[denseIndex] === 0) {
      this._batchTouchedFlag[denseIndex] = 1
      this._batchTouched[this._batchTouchedCount] = denseIndex
      this._batchTouchedCount++
    }
    this._batchWeights[denseIndex] =
      this._batchWeights[denseIndex]! + contribution
  }

  private _commitBatch(
    acceptedCount: number,
    batchWeight: number,
    replace: boolean,
  ): void {
    if (replace) this._resetMaster()

    for (let index = 0; index < this._batchTouchedCount; index++) {
      const denseIndex = this._batchTouched[index]!
      const contribution = this._batchWeights[denseIndex]!

      this._batchWeights[denseIndex] = 0
      this._batchTouchedFlag[denseIndex] = 0
      this._addWeight(denseIndex, contribution)
    }
    this._batchTouchedCount = 0

    if (replace) {
      this.pointCount = acceptedCount
      this.totalWeight = batchWeight
    } else {
      this.pointCount += acceptedCount
      this.totalWeight += batchWeight
    }
  }

  private _discardBatch(): void {
    for (let index = 0; index < this._batchTouchedCount; index++) {
      const denseIndex = this._batchTouched[index]!

      this._batchWeights[denseIndex] = 0
      this._batchTouchedFlag[denseIndex] = 0
    }
    this._batchTouchedCount = 0
  }

  private _addWeight(denseIndex: number, contribution: number): void {
    if (contribution <= 0) return

    const nextWeight = this._weights[denseIndex]! + contribution

    this._weights[denseIndex] = nextWeight

    if (this._outputSlot[denseIndex] === 0) {
      const outputIndex = this.count
      const row = Math.floor(denseIndex / this._columns)
      const column = denseIndex - row * this._columns
      const cellX = this._minCellX + column
      const cellY = this._minCellY + row
      const offset = outputIndex * FLOATS_PER_POINT

      this._outputSlot[denseIndex] = outputIndex + 1
      this.data[offset] = (cellX + 0.5) * this.cellSize
      this.data[offset + 1] = (cellY + 0.5) * this.cellSize
      this.data[offset + 2] = Math.fround(nextWeight)
      this.count++
    } else {
      const outputIndex = this._outputSlot[denseIndex]! - 1

      this.data[outputIndex * FLOATS_PER_POINT + 2] = Math.fround(nextWeight)
    }

    if (this._touchedFlag[denseIndex] === 0) {
      this._touchedFlag[denseIndex] = 1
      this._touched[this._touchedCount] = denseIndex
      this._touchedCount++
    }
  }

  private _refreshWeightStats(): void {
    let minimum = Number.POSITIVE_INFINITY
    let maximum = 0
    let logSum = 0

    for (let index = 0; index < this.count; index++) {
      const weight = this.data[index * FLOATS_PER_POINT + 2]!

      if (weight <= 0) continue
      minimum = Math.min(minimum, weight)
      maximum = Math.max(maximum, weight)
      logSum += Math.log(weight)
    }

    this.minWeight = Number.isFinite(minimum) ? minimum : 0
    this.maxWeight = maximum
    this.geometricMeanWeight =
      this.count > 0 ? Math.exp(logSum / this.count) : 0
  }
}
