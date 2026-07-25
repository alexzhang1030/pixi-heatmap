export const RESOLUTION_STEPS = [1, 0.85, 0.7, 0.5, 0.35, 0.25] as const

export interface AdaptiveResolutionOptions {
  /** Target frame time in ms. Default 16.7 (60 Hz). */
  targetFrameMs?: number
  /** EMA smoothing factor for frame time, 0..1. Default 0.1. */
  smoothing?: number
  /** Frames above target * downThreshold count as over budget. Default 1.2. */
  downThreshold?: number
  /** Consecutive over-budget frames before stepping down. Default 8. */
  downStreakFrames?: number
  /** Step up when the EMA stays below target * upThreshold. Default 0.7. */
  upThreshold?: number
  /** Consecutive calm frames required before stepping up. Default 120. */
  upStreakFrames?: number
  /** Frames to wait after a change before evaluating again. Default 30. */
  cooldownFrames?: number
}

/**
 * Frame-time feedback loop with discrete steps and asymmetric reactions:
 * stepping down needs a sustained streak of over-budget frames (a lone GC
 * spike is ignored), stepping up needs a much longer calm streak, and every
 * change triggers a cooldown, so the level cannot oscillate. Pure logic, no
 * timers — feed it measured frame deltas.
 */
export class AdaptiveResolution {
  private readonly _targetMs: number
  private readonly _smoothing: number
  private readonly _downThreshold: number
  private readonly _downStreakFrames: number
  private readonly _upThreshold: number
  private readonly _upStreakFrames: number
  private readonly _cooldownFrames: number

  private _step = 0
  private _ema = -1
  private _overStreak = 0
  private _calmStreak = 0
  private _cooldown = 0

  constructor(options: AdaptiveResolutionOptions = {}) {
    this._targetMs = options.targetFrameMs ?? 16.7
    this._smoothing = options.smoothing ?? 0.1
    this._downThreshold = options.downThreshold ?? 1.2
    this._downStreakFrames = options.downStreakFrames ?? 8
    this._upThreshold = options.upThreshold ?? 0.7
    this._upStreakFrames = options.upStreakFrames ?? 120
    this._cooldownFrames = options.cooldownFrames ?? 30
  }

  get scale(): number {
    return RESOLUTION_STEPS[this._step]!
  }

  get step(): number {
    return this._step
  }

  get frameTimeEma(): number {
    return this._ema
  }

  /** Feeds one measured frame delta, returns the current scale. */
  update(frameMs: number): number {
    this._ema =
      this._ema < 0
        ? frameMs
        : this._ema + (frameMs - this._ema) * this._smoothing

    if (this._cooldown > 0) {
      this._cooldown--

      return this.scale
    }

    if (frameMs > this._targetMs * this._downThreshold) {
      if (
        this._step < RESOLUTION_STEPS.length - 1 &&
        ++this._overStreak >= this._downStreakFrames
      ) {
        this._step++
        this._overStreak = 0
        this._calmStreak = 0
        this._cooldown = this._cooldownFrames
      }
    } else {
      this._overStreak = 0
    }

    if (this._ema < this._targetMs * this._upThreshold) {
      if (this._step > 0 && ++this._calmStreak >= this._upStreakFrames) {
        this._step--
        this._calmStreak = 0
        this._cooldown = this._cooldownFrames
      }
    } else {
      this._calmStreak = 0
    }

    return this.scale
  }

  reset(): void {
    this._step = 0
    this._ema = -1
    this._overStreak = 0
    this._calmStreak = 0
    this._cooldown = 0
  }
}
