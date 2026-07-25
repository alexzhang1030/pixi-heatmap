import type { HeatmapPoint } from "../types"

export const FLOATS_PER_POINT = 3

/**
 * Preallocated interleaved (x, y, weight) storage with dirty byte-range
 * tracking. No allocations after the backing array has grown to capacity.
 */
export class PointStore {
  data: Float32Array
  count = 0

  private _dirtyMin = -1
  private _dirtyMax = -1
  private _appendOnly = false

  constructor(capacity = 1024) {
    this.data = new Float32Array(capacity * FLOATS_PER_POINT)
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

  setPoints(points: HeatmapPoint[]): void {
    this._ensureCapacity(points.length)
    this.count = points.length

    const data = this.data

    for (let i = 0; i < points.length; i++) {
      const point = points[i]!
      const offset = i * FLOATS_PER_POINT

      data[offset] = point.x
      data[offset + 1] = point.y
      data[offset + 2] = point.value ?? 1
    }

    this._markDirty(0, points.length - 1)
    this._appendOnly = false
  }

  /** Writes a batch of raw (x, y, weight) triples without allocating. */
  setRaw(source: Float32Array, count: number): void {
    this._ensureCapacity(count)
    this.data.set(source.subarray(0, count * FLOATS_PER_POINT))
    this.count = count
    this._markDirty(0, count - 1)
    this._appendOnly = false
  }

  addPoint(point: HeatmapPoint): void {
    const index = this.count

    this._ensureCapacity(index + 1)
    this.count = index + 1

    const offset = index * FLOATS_PER_POINT

    this.data[offset] = point.x
    this.data[offset + 1] = point.y
    this.data[offset + 2] = point.value ?? 1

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

    data.set(this.data.subarray(0, this.count * FLOATS_PER_POINT))
    this.data = data
  }
}
