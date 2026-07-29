import type { HeatmapPoint, HeatmapTrustedRawOptions } from "../types"

export const FLOATS_PER_POINT = 3

function assertCoordinate(name: "x" | "y", value: number): void {
  if (!Number.isFinite(value)) {
    throw new RangeError(`${name} must be a finite number`)
  }
  if (!Number.isFinite(Math.fround(value))) {
    throw new RangeError(`${name} must be representable as Float32`)
  }
}

function assertValue(value: number): void {
  if (!Number.isFinite(value) || value < 0) {
    throw new RangeError("value must be a non-negative finite number")
  }
  if (!Number.isFinite(Math.fround(value))) {
    throw new RangeError("value must be representable as Float32")
  }
}

function assertEncodedCoordinate(name: "x" | "y", value: number): void {
  // Float32Array has already applied Float32 encoding. A finite check covers
  // NaN and overflowed Infinity without another Math.fround per record.
  if (!Number.isFinite(value)) {
    throw new RangeError(`${name} must be a finite number`)
  }
}

function assertEncodedValue(value: number): void {
  // The source array already guarantees Float32 representation.
  if (!Number.isFinite(value) || value < 0) {
    throw new RangeError("value must be a non-negative finite number")
  }
}

function assertTotalWeight(value: number): void {
  if (!Number.isFinite(Math.fround(value))) {
    throw new RangeError("total point weight must be representable as Float32")
  }
}

function validatePoint(point: HeatmapPoint): void {
  assertCoordinate("x", point.x)
  assertCoordinate("y", point.y)
  assertValue(point.value ?? 1)
}

/**
 * Preallocated interleaved (x, y, weight) storage with dirty byte-range
 * tracking. No allocations after the backing array has grown to capacity.
 */
export class PointStore {
  data: Float32Array
  count = 0

  private readonly _minimumCapacity: number
  private _bornFrames: Uint32Array
  private _dataIsBorrowed = false
  private _dirtyMin = -1
  private _dirtyMax = -1
  private _appendOnly = false
  private _totalWeight = 0
  private _maxWeight = 0
  private _minWeight = 0
  private _logWeightSum = 0

  constructor(capacity = 1024) {
    this._minimumCapacity = Math.max(1, Math.ceil(capacity))
    this.data = new Float32Array(this._minimumCapacity * FLOATS_PER_POINT)
    this._bornFrames = new Uint32Array(this._minimumCapacity)
  }

  get capacity(): number {
    return this.data.length / FLOATS_PER_POINT
  }

  get totalWeight(): number {
    return this._totalWeight
  }

  get maxWeight(): number {
    return this._maxWeight
  }

  get minWeight(): number {
    return this._minWeight
  }

  get geometricMeanWeight(): number {
    return this.count > 0 ? Math.exp(this._logWeightSum / this.count) : 0
  }

  get dirty(): boolean {
    return this._dirtyMin >= 0
  }

  /** Dirty point index range [min, max], inclusive. Only valid when dirty. */
  get dirtyMin(): number {
    return this._dirtyMin
  }

  get dirtyMax(): number {
    return this._dirtyMax
  }

  /**
   * True when every change in the current dirty epoch is a tail append
   * (addPoint only). Such epochs can be splatted incrementally with
   * clear:false, preserving any decayed history in the accumulation target.
   */
  get appendOnly(): boolean {
    return this._appendOnly
  }

  setPoints(points: HeatmapPoint[], bornFrame = 0): void {
    let activeCount = 0
    let totalWeight = 0
    let maxWeight = 0
    let minimumPositiveWeight = Number.POSITIVE_INFINITY
    let logWeightSum = 0

    for (const point of points) {
      validatePoint(point)
      const weight = point.value ?? 1

      if (weight === 0) continue
      activeCount++
      totalWeight += weight
      maxWeight = Math.max(maxWeight, weight)
      minimumPositiveWeight = Math.min(minimumPositiveWeight, weight)
      logWeightSum += Math.log(weight)
    }
    assertTotalWeight(totalWeight)

    this._prepareReplacementCapacity(activeCount)
    this.count = activeCount
    this._totalWeight = totalWeight
    this._maxWeight = maxWeight
    this._minWeight = activeCount > 0 ? minimumPositiveWeight : 0
    this._logWeightSum = logWeightSum

    const data = this.data
    const bornFrames = this._bornFrames
    let writeIndex = 0

    for (const point of points) {
      const weight = point.value ?? 1

      if (weight === 0) continue
      const offset = writeIndex * FLOATS_PER_POINT

      data[offset] = point.x
      data[offset + 1] = point.y
      data[offset + 2] = weight
      bornFrames[writeIndex] = bornFrame
      writeIndex++
    }

    this._markDirty(0, activeCount - 1)
    this._appendOnly = false
  }

  /** Writes a batch of raw (x, y, weight) triples without allocating. */
  setRaw(source: Float32Array, count: number, bornFrame = 0): void {
    if (
      !Number.isSafeInteger(count) ||
      count < 0 ||
      count * FLOATS_PER_POINT > source.length
    ) {
      throw new RangeError(
        "count must be a non-negative integer within the source length",
      )
    }
    let activeCount = 0
    let totalWeight = 0
    let maxWeight = 0
    let minimumPositiveWeight = Number.POSITIVE_INFINITY
    let logWeightSum = 0

    for (let index = 0; index < count; index++) {
      const offset = index * FLOATS_PER_POINT
      const weight = source[offset + 2]!

      assertEncodedCoordinate("x", source[offset]!)
      assertEncodedCoordinate("y", source[offset + 1]!)
      assertEncodedValue(weight)
      if (weight === 0) continue
      activeCount++
      totalWeight += weight
      if (weight > maxWeight) maxWeight = weight
      if (weight < minimumPositiveWeight) minimumPositiveWeight = weight
      if (weight !== 1) logWeightSum += Math.log(weight)
    }
    assertTotalWeight(totalWeight)

    this._prepareReplacementCapacity(activeCount)

    if (activeCount === count) {
      this.data.set(source.subarray(0, count * FLOATS_PER_POINT))
      this._bornFrames.fill(bornFrame, 0, count)
    } else {
      let writeIndex = 0

      for (let readIndex = 0; readIndex < count; readIndex++) {
        const sourceOffset = readIndex * FLOATS_PER_POINT

        if (source[sourceOffset + 2] === 0) continue
        const targetOffset = writeIndex * FLOATS_PER_POINT

        this.data[targetOffset] = source[sourceOffset]!
        this.data[targetOffset + 1] = source[sourceOffset + 1]!
        this.data[targetOffset + 2] = source[sourceOffset + 2]!
        this._bornFrames[writeIndex] = bornFrame
        writeIndex++
      }
    }
    this.count = activeCount
    this._totalWeight = totalWeight
    this._maxWeight = maxWeight
    this._minWeight = activeCount > 0 ? minimumPositiveWeight : 0
    this._logWeightSum = logWeightSum
    this._markDirty(0, activeCount - 1)
    this._appendOnly = false
  }

  /**
   * Borrows a prevalidated positive-weight snapshot and its precomputed
   * statistics. This path performs O(1) structural checks and keeps the
   * source array as the active storage.
   */
  setRawTrusted(
    source: Float32Array,
    options: HeatmapTrustedRawOptions,
  ): void {
    this._adoptTrustedSnapshot(source, options, true)
  }

  addPoint(point: HeatmapPoint, bornFrame = 0): void {
    validatePoint(point)
    const weight = point.value ?? 1

    if (weight === 0) return
    const totalWeight = this._totalWeight + weight

    assertTotalWeight(totalWeight)

    const index = this.count

    this._ensureCapacity(index + 1)
    this.count = index + 1

    const offset = index * FLOATS_PER_POINT

    this.data[offset] = point.x
    this.data[offset + 1] = point.y
    this.data[offset + 2] = weight
    this._bornFrames[index] = bornFrame
    this._totalWeight = totalWeight
    this._maxWeight = Math.max(this._maxWeight, weight)
    this._minWeight =
      this._minWeight === 0 ? weight : Math.min(this._minWeight, weight)
    this._logWeightSum += Math.log(weight)

    if (this._dirtyMin < 0) this._appendOnly = true
    this._markDirty(index, index)
  }

  addPoints(points: readonly HeatmapPoint[], bornFrame = 0): void {
    let activeCount = 0
    let batchWeight = 0
    let maxWeight = 0
    let minimumPositiveWeight = Number.POSITIVE_INFINITY
    let logWeightSum = 0

    for (const point of points) {
      validatePoint(point)
      const weight = point.value ?? 1

      if (weight === 0) continue
      activeCount++
      batchWeight += weight
      maxWeight = Math.max(maxWeight, weight)
      minimumPositiveWeight = Math.min(minimumPositiveWeight, weight)
      logWeightSum += Math.log(weight)
    }

    const totalWeight = this._totalWeight + batchWeight

    assertTotalWeight(totalWeight)
    if (activeCount === 0) return

    const start = this.count
    const end = start + activeCount

    this._ensureCapacity(end)

    let writeIndex = start

    for (const point of points) {
      const weight = point.value ?? 1

      if (weight === 0) continue
      const offset = writeIndex * FLOATS_PER_POINT

      this.data[offset] = point.x
      this.data[offset + 1] = point.y
      this.data[offset + 2] = weight
      this._bornFrames[writeIndex] = bornFrame
      writeIndex++
    }

    this.count = end
    this._totalWeight = totalWeight
    this._maxWeight = Math.max(this._maxWeight, maxWeight)
    this._minWeight =
      this._minWeight === 0
        ? minimumPositiveWeight
        : Math.min(this._minWeight, minimumPositiveWeight)
    this._logWeightSum += logWeightSum
    if (this._dirtyMin < 0) this._appendOnly = true
    this._markDirty(start, end - 1)
  }

  addRaw(
    source: Float32Array,
    count: number = Math.floor(source.length / FLOATS_PER_POINT),
    bornFrame = 0,
  ): void {
    if (
      !Number.isSafeInteger(count) ||
      count < 0 ||
      count * FLOATS_PER_POINT > source.length
    ) {
      throw new RangeError(
        "count must be a non-negative integer within the source length",
      )
    }

    let activeCount = 0
    let batchWeight = 0
    let maxWeight = 0
    let minimumPositiveWeight = Number.POSITIVE_INFINITY
    let logWeightSum = 0

    for (let index = 0; index < count; index++) {
      const offset = index * FLOATS_PER_POINT
      const weight = source[offset + 2]!

      assertEncodedCoordinate("x", source[offset]!)
      assertEncodedCoordinate("y", source[offset + 1]!)
      assertEncodedValue(weight)
      if (weight === 0) continue
      activeCount++
      batchWeight += weight
      maxWeight = Math.max(maxWeight, weight)
      minimumPositiveWeight = Math.min(minimumPositiveWeight, weight)
      logWeightSum += Math.log(weight)
    }

    const totalWeight = this._totalWeight + batchWeight

    assertTotalWeight(totalWeight)
    if (activeCount === 0) return

    const start = this.count
    const end = start + activeCount

    this._ensureCapacity(end)

    let writeIndex = start

    for (let readIndex = 0; readIndex < count; readIndex++) {
      const sourceOffset = readIndex * FLOATS_PER_POINT
      const weight = source[sourceOffset + 2]!

      if (weight === 0) continue
      const targetOffset = writeIndex * FLOATS_PER_POINT

      this.data[targetOffset] = source[sourceOffset]!
      this.data[targetOffset + 1] = source[sourceOffset + 1]!
      this.data[targetOffset + 2] = weight
      this._bornFrames[writeIndex] = bornFrame
      writeIndex++
    }

    this.count = end
    this._totalWeight = totalWeight
    this._maxWeight = Math.max(this._maxWeight, maxWeight)
    this._minWeight =
      this._minWeight === 0
        ? minimumPositiveWeight
        : Math.min(this._minWeight, minimumPositiveWeight)
    this._logWeightSum += logWeightSum
    if (this._dirtyMin < 0) this._appendOnly = true
    this._markDirty(start, end - 1)
  }

  /**
   * Adopts a fixed-capacity aggregate snapshot without copying it. The
   * caller owns future writes and supplies the complete positive-weight
   * statistics after each flush.
   */
  adoptAggregateSnapshot(
    source: Float32Array,
    count: number,
    totalWeight: number,
    minWeight: number,
    maxWeight: number,
    geometricMeanWeight: number,
  ): void {
    this._adoptTrustedSnapshot(
      source,
      {
        count,
        totalWeight,
        minWeight,
        maxWeight,
        geometricMeanWeight,
      },
      false,
    )
  }

  clear(): void {
    if (this._dataIsBorrowed) {
      this.data = new Float32Array(
        this._minimumCapacity * FLOATS_PER_POINT,
      )
      this._bornFrames = new Uint32Array(this._minimumCapacity)
      this._dataIsBorrowed = false
    }
    this.count = 0
    this._totalWeight = 0
    this._maxWeight = 0
    this._minWeight = 0
    this._logWeightSum = 0
    this._dirtyMin = -1
    this._dirtyMax = -1
    this._appendOnly = false
  }

  clearDirty(): void {
    this._dirtyMin = -1
    this._dirtyMax = -1
    this._appendOnly = false
  }

  /**
   * Applies accumulated decay to the retained source history, rebases every
   * surviving point to `currentFrame`, and removes contributions below the
   * accumulation texture's precision floor.
   *
   * The GPU field already contains the same decay, so this source-only
   * compaction leaves the current frame unchanged and keeps future rebuilds
   * aligned with it.
   *
   * @returns number of removed points
   */
  compactDecay(
    currentFrame: number,
    retention: number,
    minWeight: number,
  ): number {
    this._detachBorrowedData(this.count)
    const previousCount = this.count
    let writeIndex = 0
    let totalWeight = 0
    let maxWeight = 0
    let minimumPositiveWeight = Number.POSITIVE_INFINITY
    let logWeightSum = 0

    for (let readIndex = 0; readIndex < previousCount; readIndex++) {
      const readOffset = readIndex * FLOATS_PER_POINT
      const age = Math.max(0, currentFrame - this._bornFrames[readIndex]!)
      const weight = this.data[readOffset + 2]! * Math.pow(retention, age)

      if (Math.abs(weight) <= minWeight) continue

      const writeOffset = writeIndex * FLOATS_PER_POINT

      this.data[writeOffset] = this.data[readOffset]!
      this.data[writeOffset + 1] = this.data[readOffset + 1]!
      this.data[writeOffset + 2] = weight
      this._bornFrames[writeIndex] = currentFrame
      totalWeight += weight
      maxWeight = Math.max(maxWeight, weight)
      minimumPositiveWeight = Math.min(minimumPositiveWeight, weight)
      logWeightSum += Math.log(weight)
      writeIndex++
    }

    this.count = writeIndex
    this._totalWeight = totalWeight
    this._maxWeight = maxWeight
    this._minWeight = writeIndex > 0 ? minimumPositiveWeight : 0
    this._logWeightSum = logWeightSum
    this._dirtyMin = -1
    this._dirtyMax = -1
    this._appendOnly = false
    this._shrinkRetainingData(writeIndex)

    return previousCount - writeIndex
  }

  private _markDirty(min: number, max: number): void {
    if (min > max) return

    if (this._dirtyMin < 0) {
      this._dirtyMin = min
      this._dirtyMax = max
    } else {
      this._dirtyMin = Math.min(this._dirtyMin, min)
      this._dirtyMax = Math.max(this._dirtyMax, max)
    }
  }

  private _ensureCapacity(required: number): void {
    if (this._dataIsBorrowed) {
      this._detachBorrowedData(required)

      return
    }
    if (required <= this.capacity) return

    let capacity = Math.max(1, this.capacity)

    while (capacity < required) capacity *= 2

    const data = new Float32Array(capacity * FLOATS_PER_POINT)
    const bornFrames = new Uint32Array(capacity)

    data.set(this.data.subarray(0, this.count * FLOATS_PER_POINT))
    bornFrames.set(this._bornFrames.subarray(0, this.count))
    this.data = data
    this._bornFrames = bornFrames
  }

  private _prepareReplacementCapacity(required: number): void {
    if (this._dataIsBorrowed) {
      const capacity = this._replacementCapacity(required)

      this.data = new Float32Array(capacity * FLOATS_PER_POINT)
      this._bornFrames = new Uint32Array(capacity)
      this._dataIsBorrowed = false

      return
    }
    if (required > this.capacity) {
      this._ensureCapacity(required)

      return
    }

    if (this.capacity <= Math.max(this._minimumCapacity, required * 4)) {
      return
    }

    const capacity = this._replacementCapacity(required)

    this.data = new Float32Array(capacity * FLOATS_PER_POINT)
    this._bornFrames = new Uint32Array(capacity)
  }

  private _shrinkRetainingData(required: number): void {
    if (this.capacity <= Math.max(this._minimumCapacity, required * 4)) {
      return
    }

    const capacity = this._replacementCapacity(required)
    const data = new Float32Array(capacity * FLOATS_PER_POINT)
    const bornFrames = new Uint32Array(capacity)

    data.set(this.data.subarray(0, required * FLOATS_PER_POINT))
    bornFrames.set(this._bornFrames.subarray(0, required))
    this.data = data
    this._bornFrames = bornFrames
  }

  private _replacementCapacity(required: number): number {
    let capacity = this._minimumCapacity

    while (capacity < required) capacity *= 2

    return capacity
  }

  private _adoptTrustedSnapshot(
    source: Float32Array,
    options: HeatmapTrustedRawOptions,
    dirty: boolean,
  ): void {
    const {
      count,
      totalWeight,
      minWeight,
      maxWeight,
      geometricMeanWeight,
    } = options

    if (
      !Number.isSafeInteger(count) ||
      count < 0 ||
      source.length % FLOATS_PER_POINT !== 0 ||
      count * FLOATS_PER_POINT > source.length
    ) {
      throw new RangeError(
        "count must be a non-negative integer within a complete-triple source",
      )
    }
    if (count === 0) {
      if (
        totalWeight !== 0 ||
        minWeight !== 0 ||
        maxWeight !== 0 ||
        geometricMeanWeight !== 0
      ) {
        throw new RangeError(
          "an empty trusted snapshot requires zero weight statistics",
        )
      }
    } else {
      assertValue(totalWeight)
      assertTotalWeight(totalWeight)
      assertValue(minWeight)
      assertValue(maxWeight)
      assertValue(geometricMeanWeight)
      if (
        minWeight === 0 ||
        maxWeight === 0 ||
        geometricMeanWeight === 0 ||
        minWeight > geometricMeanWeight ||
        geometricMeanWeight > maxWeight ||
        minWeight > maxWeight ||
        totalWeight < minWeight ||
        totalWeight < maxWeight
      ) {
        throw new RangeError(
          "trusted snapshot statistics must describe positive weights",
        )
      }
    }

    this.data = source
    this.count = count
    this._dataIsBorrowed = true
    this._totalWeight = totalWeight
    this._minWeight = minWeight
    this._maxWeight = maxWeight
    this._logWeightSum =
      count > 0 ? Math.log(geometricMeanWeight) * count : 0
    if (dirty && count > 0) {
      this._dirtyMin = 0
      this._dirtyMax = count - 1
    } else {
      this._dirtyMin = -1
      this._dirtyMax = -1
    }
    this._appendOnly = false
  }

  private _detachBorrowedData(required: number): void {
    if (!this._dataIsBorrowed) return

    let capacity = Math.max(this._minimumCapacity, this.capacity)

    while (capacity < required) capacity *= 2

    const data = new Float32Array(capacity * FLOATS_PER_POINT)
    const bornFrames = new Uint32Array(capacity)

    data.set(this.data.subarray(0, this.count * FLOATS_PER_POINT))
    bornFrames.set(this._bornFrames.subarray(0, this.count))
    this.data = data
    this._bornFrames = bornFrames
    this._dataIsBorrowed = false
  }
}
