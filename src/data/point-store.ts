import type { HeatmapPoint } from "../types"

export const FLOATS_PER_POINT = 3

/**
 * Preallocated interleaved (x, y, weight) storage with dirty byte-range
 * tracking. No allocations after the backing array has grown to capacity.
 */
export class PointStore {
  data: Float32Array
  count = 0

  private _bornFrames: Uint32Array
  private _dirtyMin = -1
  private _dirtyMax = -1
  private _appendOnly = false

  constructor(capacity = 1024) {
    this.data = new Float32Array(capacity * FLOATS_PER_POINT)
    this._bornFrames = new Uint32Array(capacity)
  }

  get capacity(): number {
    return this.data.length / FLOATS_PER_POINT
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
    this._ensureCapacity(points.length)
    this.count = points.length

    const data = this.data
    const bornFrames = this._bornFrames

    for (let i = 0; i < points.length; i++) {
      const point = points[i]!
      const offset = i * FLOATS_PER_POINT

      data[offset] = point.x
      data[offset + 1] = point.y
      data[offset + 2] = point.value ?? 1
      bornFrames[i] = bornFrame
    }

    this._markDirty(0, points.length - 1)
    this._appendOnly = false
  }

  /** Writes a batch of raw (x, y, weight) triples without allocating. */
  setRaw(source: Float32Array, count: number, bornFrame = 0): void {
    this._ensureCapacity(count)
    this.data.set(source.subarray(0, count * FLOATS_PER_POINT))
    this._bornFrames.fill(bornFrame, 0, count)
    this.count = count
    this._markDirty(0, count - 1)
    this._appendOnly = false
  }

  addPoint(point: HeatmapPoint, bornFrame = 0): void {
    const index = this.count

    this._ensureCapacity(index + 1)
    this.count = index + 1

    const offset = index * FLOATS_PER_POINT

    this.data[offset] = point.x
    this.data[offset + 1] = point.y
    this.data[offset + 2] = point.value ?? 1
    this._bornFrames[index] = bornFrame

    if (this._dirtyMin < 0) this._appendOnly = true
    this._markDirty(index, index)
  }

  clear(): void {
    this.count = 0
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
    const previousCount = this.count
    let writeIndex = 0

    for (let readIndex = 0; readIndex < previousCount; readIndex++) {
      const readOffset = readIndex * FLOATS_PER_POINT
      const age = Math.max(0, currentFrame - this._bornFrames[readIndex]!)
      const weight =
        this.data[readOffset + 2]! * Math.pow(retention, age)

      if (Math.abs(weight) <= minWeight) continue

      const writeOffset = writeIndex * FLOATS_PER_POINT

      this.data[writeOffset] = this.data[readOffset]!
      this.data[writeOffset + 1] = this.data[readOffset + 1]!
      this.data[writeOffset + 2] = weight
      this._bornFrames[writeIndex] = currentFrame
      writeIndex++
    }

    this.count = writeIndex
    this._dirtyMin = -1
    this._dirtyMax = -1
    this._appendOnly = false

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
    if (required <= this.capacity) return

    let capacity = this.capacity

    while (capacity < required) capacity *= 2

    const data = new Float32Array(capacity * FLOATS_PER_POINT)
    const bornFrames = new Uint32Array(capacity)

    data.set(this.data.subarray(0, this.count * FLOATS_PER_POINT))
    bornFrames.set(this._bornFrames.subarray(0, this.count))
    this.data = data
    this._bornFrames = bornFrames
  }
}
