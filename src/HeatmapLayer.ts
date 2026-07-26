import { Container, Matrix, RenderTexture, Texture } from "pixi.js"

import type {
  DestroyOptions,
  Renderer,
  RenderOptions,
  TextureSource,
} from "pixi.js"

import { AdaptiveResolution } from "./adaptive"
import { ColorizeMesh } from "./ColorizeMesh"
import {
  aggregatePoints,
  createAggregationScratch,
  estimateMaxIntensity,
} from "./data/aggregate"
import { PointStore } from "./data/point-store"
import { createHeatmapWorker, WorkerAggregator } from "./data/worker/bridge"
import { DecayPass } from "./decay"
import { buildLutData, createGradientTexture, LUT_SIZE } from "./gradient"
import { IntensityPass } from "./intensity/IntensityPass"
import {
  assertFinite,
  assertPositiveFinite,
  assertUnitInterval,
  resolveOptions,
} from "./types"
import { ensureWebgpuPipelineFormats } from "./webgpu-pipeline-format"

import type { AggregationBounds, AggregationScratch } from "./data/aggregate"
import type {
  HeatmapGradient,
  HeatmapLayerOptions,
  HeatmapPoint,
  ResolvedHeatmapLayerOptions,
} from "./types"

type AccumulationFormat = "rgba16float" | "rgba8unorm"

type ReleaseFn = () => void

const DECAY_COMPACTION_INTERVAL = 60
const FLOAT16_MIN_SUBNORMAL = 2 ** -24
const UNORM8_HALF_STEP = 0.5 / 255
const SYNC_RESULT_POOL_LIMIT = 4
const SYNC_RESULT_MIN_POINTS = 1024

interface PendingResult {
  data: Float32Array
  count: number
  append: boolean
  /** store.count captured at submit time — the tail cursor this job covers. */
  end: number
  release: ReleaseFn | null
}

function detectAccumulationFormat(renderer: Renderer): AccumulationFormat {
  const gl = (renderer as { gl?: unknown }).gl

  if (gl !== undefined) {
    const extensions = (renderer as {
      context?: { extensions?: { colorBufferFloat?: unknown } }
    }).context?.extensions

    return extensions?.colorBufferFloat ? "rgba16float" : "rgba8unorm"
  }

  // rgba16float is renderable and blendable in core WebGPU.
  return "rgba16float"
}

export class HeatmapLayer extends Container {
  private _options: ResolvedHeatmapLayerOptions
  private readonly _aggregationCellSizeFollowsRadius: boolean
  private readonly _store = new PointStore()
  private readonly _intensity: IntensityPass
  private readonly _colorize: ColorizeMesh
  /**
   * Single render-group for the frame's splat writes into the accumulation
   * RT (full chunk splat + staged appends). Children are toggled, never
   * re-parented, so multi-chunk frames cost one renderer.render() —
   * per-call CPU overhead dominates on WebGPU. The decay pass is NOT in
   * here: parenting its mesh breaks its draw on WebGPU (see gotchas.md).
   */
  private readonly _frame = new Container({ label: "heatmap-frame" })
  private readonly _frameRenderOptions: RenderOptions = {
    container: this._frame,
    clear: false,
  }
  private readonly _decayRenderOptions: RenderOptions = {
    container: this._frame,
    clear: true,
  }
  private readonly _lutData = new Uint8ClampedArray(LUT_SIZE * 4)
  private readonly _scratch: AggregationScratch = createAggregationScratch()
  private readonly _aggregationBounds: AggregationBounds
  private _aggregator: WorkerAggregator | null = null
  private _workerFailed = false
  private _decayPass: DecayPass | null = null
  private _adaptive: AdaptiveResolution | null = null

  private _rt: RenderTexture | null = null
  private _rtBack: RenderTexture | null = null
  private _lutTexture: Texture
  private _format: AccumulationFormat = "rgba16float"
  private _resolutionScale = 1
  private _zoom = 1
  private _maxIntensity: number
  private _aggOut = new Float32Array(0)
  private readonly _syncResultPool: Float32Array[] = []
  private _decayFrame = 0
  private _lastDecayCompactionFrame = 0
  private _resourcesDestroyed = false

  private _fullSplatNeeded = true
  private _incrementalMin = -1
  private _incrementalMax = -1
  /**
   * Aggregation results that have landed (worker callback or sync path) but
   * not yet been applied. A queue, not a slot: the worker can deliver more
   * than one result between frames, and a single-slot field silently drops
   * every result but the last while their tails advance — permanent loss.
   */
  private readonly _pendingResults: PendingResult[] = []
  /** Append results drained this frame, waiting to be splatted in _render. */
  private readonly _pendingSplats: PendingResult[] = []
  private _appendsSinceSync = false
  /**
   * Points below this index are covered by a landed aggregation result;
   * append aggregation jobs always start here, never at the dirty-range
   * start, so worker jobs dropped by the latest-wins queue are re-covered by
   * the next submission instead of silently losing points. Advanced when a
   * result lands (not when it is splatted) so a job sent while an earlier
   * one is in flight starts where the earlier one ends instead of
   * re-aggregating — and double-splatting — its tail.
   */
  private _aggTailStart = 0
  /**
   * Bumped every time the store is replaced wholesale (setPoints/clear).
   * Worker results carrying an older epoch are stale — they describe a
   * dataset that no longer exists — and must be dropped, never splatted.
   */
  private _epoch = 0
  private _rtDirty = true
  private _autoZoom = true
  private _lastAutoMaxEstimate = Number.NEGATIVE_INFINITY
  private _autoMaxPending = false
  private _autoMaxDueAt = 0
  private _lastZoomChangeAt = 0
  private _rendering = false
  private _lastFrameTime = -1
  private _attachedRenderer: Renderer | null = null
  private readonly _prerenderListener: { prerender: () => void }
  private readonly _viewTransform = new Matrix()
  private readonly _viewAnchorParent = { x: 0, y: 0 }
  private readonly _viewAnchorLocal = { x: 0, y: 0 }
  private readonly _viewAnchorAfter = { x: 0, y: 0 }

  constructor(options: HeatmapLayerOptions) {
    super()
    this._aggregationCellSizeFollowsRadius =
      options.aggregationCellSize === undefined
    this._options = resolveOptions(options)
    this._aggregationBounds = {
      width: this._options.width,
      height: this._options.height,
    }
    this._maxIntensity =
      typeof this._options.maxIntensity === "number"
        ? this._options.maxIntensity
        : 10

    this._intensity = new IntensityPass()
    this._intensity.root.renderable = false
    this._intensity.stagingRoot.renderable = false
    this._frame.addChild(this._intensity.root, this._intensity.stagingRoot)

    this._lutTexture = createGradientTexture(
      buildLutData(
        this._options.gradient,
        this._options.minOpacity,
        this._lutData,
      ),
    )

    this._colorize = new ColorizeMesh({
      width: this._options.width,
      height: this._options.height,
      lut: this._lutTexture,
      intensity: Texture.WHITE,
      max: this._maxIntensity,
      mode: this._options.aggregationMode === "mean" ? 1 : 0,
    })
    this.addChild(this._colorize.mesh)
    this._colorize.mesh.renderable = false

    if (this._options.resolution === "adaptive") {
      this._adaptive = new AdaptiveResolution()
    } else {
      this._resolutionScale = this._options.resolution
    }

    this._syncRadius()
    this._prerenderListener = {
      prerender: () => {
        if (this._rendering || !this._attachedRenderer || this.destroyed) return
        this.update(this._attachedRenderer)
      },
    }
  }

  get radius(): number {
    return this._options.radius
  }

  /** Aggregation grid size currently applied to the source data. */
  get aggregationCellSize(): number {
    return this._options.aggregationCellSize
  }

  /** Numeric normalization domain currently applied by the colorize pass. */
  get maxIntensity(): number {
    return this._maxIntensity
  }

  get zoom(): number {
    return this._zoom
  }

  /** Resolution scale currently applied to the accumulation texture. */
  get accumulationScale(): number {
    return this._resolutionScale
  }

  /** Current accumulation resolution scale (1 = full layer size). */
  get currentResolution(): number | null {
    return this._resolutionScale
  }

  setPoints(points: HeatmapPoint[]): void {
    this._store.setPoints(points, this._decayFrame)
    this._resetAggregationSync()
    this._fullSplatNeeded = true
    if (points.length === 0) {
      this._prepareEmptyField()
    } else {
      this._syncColorizeVisibility()
    }
  }

  /**
   * Replaces the dataset from interleaved `(x, y, weight)` triples. This is
   * the allocation-light path for binary datasets and high-volume updates.
   */
  setRaw(
    points: Float32Array,
    count: number = Math.floor(points.length / 3),
  ): void {
    this._store.setRaw(points, count, this._decayFrame)
    this._resetAggregationSync()
    this._fullSplatNeeded = true
    if (count === 0) {
      this._prepareEmptyField()
    } else {
      this._syncColorizeVisibility()
    }
  }

  addPoint(point: HeatmapPoint): void {
    const bornFrame =
      this._options.decay > 0 && !this._fullSplatNeeded
        ? this._decayFrame + 1
        : this._decayFrame

    this._store.addPoint(point, bornFrame)
    this._syncColorizeVisibility()
  }

  clear(): void {
    this._store.clear()
    this._resetAggregationSync()
    this._prepareEmptyField()
  }

  private _prepareEmptyField(): void {
    this._intensity.clear()
    this._incrementalMin = -1
    this._incrementalMax = -1
    this._fullSplatNeeded = true
    this._colorize.mesh.renderable = false
    if (this._options.maxIntensity === "auto") this._applyMaxIntensity(1)
  }

  private _syncColorizeVisibility(): void {
    this._colorize.mesh.renderable = this._rt !== null && this._store.count > 0
  }

  /**
   * Resets the append-aggregation cursor and drops any in-flight or queued
   * aggregation results. Required whenever the store is replaced wholesale:
   * `_aggTailStart` indexes into the *current* dataset, and a pending result
   * aggregated from the previous one must never be splatted onto it.
   */
  private _resetAggregationSync(): void {
    this._epoch++
    this._releasePending()
    this._aggTailStart = 0
    this._appendsSinceSync = false
  }

  private _releasePending(): void {
    for (const result of this._pendingResults) result.release?.()
    for (const splat of this._pendingSplats) splat.release?.()
    this._pendingResults.length = 0
    this._pendingSplats.length = 0
  }

  /** Sets the layer position in its parent's coordinate space. */
  moveTo(x: number, y: number): void {
    assertFinite("x", x)
    assertFinite("y", y)
    this.position.set(x, y)
  }

  /** Moves the layer by a parent-space delta. */
  moveBy(deltaX: number, deltaY: number): void {
    assertFinite("deltaX", deltaX)
    assertFinite("deltaY", deltaY)
    this.position.set(this.position.x + deltaX, this.position.y + deltaY)
  }

  /**
   * Sets a uniform local display scale while keeping the parent-space anchor
   * fixed. The anchor defaults to the layer's transform origin.
   */
  zoomTo(
    scale: number,
    anchorX: number = this.position.x,
    anchorY: number = this.position.y,
  ): void {
    assertPositiveFinite("scale", scale)
    this._captureViewAnchor(anchorX, anchorY)
    this.scale.set(scale)
    this._restoreViewAnchor()
  }

  /**
   * Multiplies the current display scale while keeping the parent-space
   * anchor fixed. Pass canvas coordinates when the layer is on app.stage.
   */
  zoomBy(
    factor: number,
    anchorX: number = this.position.x,
    anchorY: number = this.position.y,
  ): void {
    assertPositiveFinite("factor", factor)
    this._captureViewAnchor(anchorX, anchorY)
    this.scale.set(this.scale.x * factor, this.scale.y * factor)
    this._restoreViewAnchor()
  }

  /**
   * Sets rotation in radians while keeping the parent-space anchor fixed.
   * The anchor defaults to the layer's transform origin.
   */
  rotateTo(
    radians: number,
    anchorX: number = this.position.x,
    anchorY: number = this.position.y,
  ): void {
    assertFinite("radians", radians)
    this._captureViewAnchor(anchorX, anchorY)
    this.rotation = radians
    this._restoreViewAnchor()
  }

  /** Adds rotation in radians while keeping the parent-space anchor fixed. */
  rotateBy(
    deltaRadians: number,
    anchorX: number = this.position.x,
    anchorY: number = this.position.y,
  ): void {
    assertFinite("deltaRadians", deltaRadians)
    this._captureViewAnchor(anchorX, anchorY)
    this.rotation += deltaRadians
    this._restoreViewAnchor()
  }

  /** Sets the layer alpha applied by Pixi's scene-graph rendering. */
  setOpacity(opacity: number): void {
    assertUnitInterval("opacity", opacity)
    this.alpha = opacity
  }

  private _captureViewAnchor(anchorX: number, anchorY: number): void {
    assertFinite("anchorX", anchorX)
    assertFinite("anchorY", anchorY)
    this._viewAnchorParent.x = anchorX
    this._viewAnchorParent.y = anchorY
    this.updateLocalTransform()
    this.localTransform.applyInverse(
      this._viewAnchorParent,
      this._viewAnchorLocal,
    )
  }

  private _restoreViewAnchor(): void {
    this.updateLocalTransform()
    this.localTransform.apply(this._viewAnchorLocal, this._viewAnchorAfter)
    this.position.set(
      this.position.x + this._viewAnchorParent.x - this._viewAnchorAfter.x,
      this.position.y + this._viewAnchorParent.y - this._viewAnchorAfter.y,
    )
    this.updateLocalTransform()
    this._syncManualViewZoom()
  }

  private _syncManualViewZoom(): void {
    if (!this._autoZoom) return

    const transform = this.getGlobalTransform(this._viewTransform)
    const scale = Math.sqrt(
      transform.a * transform.a + transform.b * transform.b,
    )

    if (scale > 0 && Math.abs(scale - this._zoom) / this._zoom > 0.001) {
      this._setZoom(scale)
    }
  }

  /**
   * Zoom-stable density: `zoom` is the display scale the layer is shown at,
   * and the effective kernel radius is `radius / zoom`, so blobs keep a
   * constant on-screen size at any zoom level. By default the layer tracks
   * the scale of its own worldTransform every update(), so nesting it inside
   * a pixi-viewport (or any scaled/rotated parent) just works — panning and
   * rotating need nothing, and zooming keeps the on-screen density stable.
   * With `maxIntensity: "auto"` the normalization follows the radius change
   * too (throttled while the zoom is moving).
   * Calling setZoom() switches off that tracking and pins the zoom manually.
   */
  setZoom(zoom: number): void {
    assertPositiveFinite("zoom", zoom)
    this._autoZoom = false
    this._setZoom(zoom)
  }

  /** Re-enables worldTransform tracking after a manual setZoom(). */
  resumeAutoZoom(): void {
    this._autoZoom = true
  }

  private _setZoom(zoom: number): void {
    if (zoom === this._zoom) return

    const previousRadius = this._intensity.radius

    this._zoom = zoom
    this._syncRadius()
    this._lastZoomChangeAt = performance.now()
    this._rescaleAutoMaxForRadius(previousRadius)
    // The world-unit kernel radius just changed, so an "auto" max estimated
    // for the old radius no longer matches the field — re-estimate. During
    // a zoom stream this is throttled; a trailing run lands once the zoom
    // settles (see _render).
    this._updateAutoMaxThrottled(150)
    this._fullSplatNeeded = true
  }

  /**
   * The auto max comes from the hottest kernel-weighted neighborhood, and
   * that peak scales ~ r² when the kernel radius changes (dense data —
   * exactly the cells that produce the max). Rescale the current max the
   * moment the radius changes: a uniform update in the float format, and
   * free in rgba8unorm (the zoom re-splat happens anyway). Without this the
   * max only catches up in 250 ms throttle steps and the whole field pulses
   * bright/dim during a zoom stream. The throttled and trailing full
   * estimates converge the approximation.
   */
  private _rescaleAutoMaxForRadius(previousRadius: number): void {
    if (this._options.maxIntensity !== "auto") return

    const radius = this._intensity.radius

    if (previousRadius <= 0 || radius === previousRadius) return

    this._applyMaxIntensity(
      (this._maxIntensity * radius * radius) /
        (previousRadius * previousRadius),
    )
  }

  /**
   * Follows the worldTransform scale (column length — rotation-invariant,
   * so viewport rotation never disturbs it). Runs every update; a >0.1%
   * relative change triggers a zoom re-splat.
   */
  private _trackWorldZoom(): void {
    if (!this._autoZoom) return

    const t = this.worldTransform
    const scale = Math.sqrt(t.a * t.a + t.b * t.b)

    if (scale > 0 && Math.abs(scale - this._zoom) / this._zoom > 0.001) {
      this._setZoom(scale)
    }
  }

  setRadius(radius: number): void {
    assertPositiveFinite("radius", radius)
    if (radius === this._options.radius) return

    const previousRadius = this._intensity.radius

    this._options.radius = radius
    if (this._aggregationCellSizeFollowsRadius) {
      this._options.aggregationCellSize = Math.max(1, radius / 4)
    }
    this._syncRadius()
    this._lastZoomChangeAt = performance.now()
    this._rescaleAutoMaxForRadius(previousRadius)
    if (this._options.aggregation && this._store.count > 0) {
      this._resetAggregationSync()
      this._appendsSinceSync = true
    } else {
      this._updateAutoMaxThrottled(150)
    }
    this._fullSplatNeeded = true
  }

  setGradient(gradient: HeatmapGradient): void {
    this._options.gradient = gradient
    this._rebuildLut()
  }

  setMinOpacity(minOpacity: number): void {
    assertUnitInterval("minOpacity", minOpacity)
    this._options.minOpacity = minOpacity
    this._rebuildLut()
  }

  setMaxIntensity(maxIntensity: number | "auto"): void {
    if (typeof maxIntensity === "number") {
      assertPositiveFinite("maxIntensity", maxIntensity)
    }
    this._options.maxIntensity = maxIntensity

    if (maxIntensity !== "auto") {
      this._applyMaxIntensity(maxIntensity)
      this._autoMaxPending = false
      this._autoMaxDueAt = 0
    } else if (this._options.aggregation && this._store.count > 0) {
      this._resetAggregationSync()
      this._appendsSinceSync = true
      this._fullSplatNeeded = true
    } else {
      this._updateAutoMax()
    }
  }

  resize(width: number, height: number): void {
    assertPositiveFinite("width", width)
    assertPositiveFinite("height", height)
    if (width === this._options.width && height === this._options.height) return

    this._options.width = width
    this._options.height = height
    this._aggregationBounds.width = width
    this._aggregationBounds.height = height
    this._resizeTargets()
    this._fullSplatNeeded = true
  }

  /**
   * Drives the accumulation pass. Dirty-gated: with static data and decay
   * off, it costs nothing after the first splat. Call every frame from
   * app.ticker, or once via attach(renderer) to hook the renderer's
   * prerender runner automatically.
   */
  update(renderer: Renderer): void {
    if (this._rendering || this.destroyed) return

    this._rendering = true

    try {
      this._updateFrame(renderer)
    } finally {
      this._rendering = false
    }
  }

  /** Hooks renderer.runners.prerender so update() runs every render. */
  attach(renderer: Renderer): void {
    if (this._attachedRenderer === renderer) return

    this.detach()
    this._attachedRenderer = renderer
    renderer.runners.prerender.add(this._prerenderListener)
  }

  detach(): void {
    if (!this._attachedRenderer) return

    this._attachedRenderer.runners.prerender.remove(this._prerenderListener)
    this._attachedRenderer = null
  }

  destroy(options?: DestroyOptions): void {
    if (!this._resourcesDestroyed) {
      this._resourcesDestroyed = true
      this.detach()
      this._releasePending()
      this._syncResultPool.length = 0
      this._aggregator?.dispose()
      this._aggregator = null
      this._intensity.destroy()
      this._frame.destroy({ children: false })
      this._decayPass?.destroy()
      this._decayPass = null
      this.removeChild(this._colorize.mesh)
      this._colorize.destroy()
      this._rt?.destroy(true)
      this._rtBack?.destroy(true)
      this._rt = null
      this._rtBack = null
      this._lutTexture.destroy(true)
    }

    super.destroy(options)
  }

  private _updateFrame(renderer: Renderer): void {
    const now = performance.now()
    const frameMs = this._lastFrameTime < 0 ? 0 : now - this._lastFrameTime

    this._lastFrameTime = now

    this._trackWorldZoom()

    if (this._adaptive && frameMs > 0) {
      const scale = this._adaptive.update(frameMs)

      if (scale !== this._resolutionScale) {
        this._resolutionScale = scale
        this._resizeTargets()
        this._fullSplatNeeded = true
      }
    }

    if (this._store.dirty) {
      const dirtyMin = this._store.dirtyMin
      const dirtyMax = this._store.dirtyMax

      if (this._options.decay > 0) {
        if (!this._fullSplatNeeded && this._store.appendOnly) {
          if (this._options.aggregation) {
            this._aggregateDecayAppend(dirtyMin, dirtyMax)
          } else {
            this._trackIncremental(dirtyMin, dirtyMax)
          }
        }
      } else if (this._options.aggregation) {
        // Pure tail appends aggregate among themselves and splat additively
        // onto the existing field — a full clear+re-splat per batch would
        // reset any decayed history and visibly flash. Jobs start at
        // _aggTailStart (not dirtyMin) so points from jobs dropped by the
        // worker's latest-wins queue are re-covered. Everything else
        // re-aggregates the whole store.
        const incremental =
          this._store.appendOnly &&
          !this._fullSplatNeeded &&
          this._aggTailStart > 0

        this._submitAggregation(
          incremental ? this._aggTailStart : 0,
          incremental,
        )
      } else {
        this._intensity.write(
          this._store.data,
          this._store.count,
          dirtyMin,
          dirtyMax,
        )
        this._trackIncremental(dirtyMin, dirtyMax)
        this._updateAutoMaxThrottled()
      }

      this._store.clearDirty()
    }

    this._applyPendingResult()
    this._render(renderer)
  }

  private _render(renderer: Renderer): void {
    ensureWebgpuPipelineFormats(renderer)

    if (!this._rt) {
      this._initTargets(renderer)
    }

    const decay = this._options.decay > 0

    if (decay && this._fullSplatNeeded) {
      this._rebuildDecaySnapshot()
    }

    // Trailing auto-max estimate: during a zoom stream the throttle in
    // _setZoom defers re-estimation; once the zoom has settled for a beat,
    // run it before a pending full splat can end this frame early. In the
    // float format this only updates the colorize pass's max uniform; in
    // rgba8unorm
    // it keeps the replacement splat on the same frame.
    const now = performance.now()

    if (
      this._autoMaxPending &&
      now >= this._autoMaxDueAt &&
      now - this._lastZoomChangeAt > 150
    ) {
      this._updateAutoMax()
    }

    // Full re-splat: draws the master chunk buffers and replaces the whole
    // field, so it renders alone with clear:true. Skipping decay here is
    // not a behavior change — the old code ran decay first and then
    // cleared its output with this very render.
    if (this._fullSplatNeeded) {
      if (
        this._options.aggregation &&
        this._appendsSinceSync &&
        this._store.count > 0
      ) {
        // Master chunk buffers no longer match the store (appends went
        // straight onto the field) — re-aggregate everything first; the
        // splat happens when the result lands.
        this._submitAggregation(0, false)
      } else {
        this._fullSplatNeeded = false
        this._incrementalMin = -1
        this._incrementalMax = -1
        this._setFrameChildren(true, false)
        this._frameRenderOptions.target = this._rt!
        this._frameRenderOptions.clear = true
        renderer.render(this._frameRenderOptions)
        this._rtDirty = false
      }
      // A full splat rewrites the whole field; anything staged below would
      // either double-count or draw into a stale target, so the frame ends
      // here. Queued append splats (only reachable via the aggregation
      // branch above) land on a later frame.
      if (!this._fullSplatNeeded) return
    }

    // Stage incremental work. Aggregation appends win over the raw dirty
    // range; the two never co-occur in one frame.
    let staged = 0

    if (this._pendingSplats.length > 0) {
      const splats = this._pendingSplats

      for (const splat of splats) {
        for (
          let start = 0;
          start < splat.count;
          start += this._intensity.chunkSize
        ) {
          this._intensity.stageRange(splat.data, start, splat.count - start)
          staged++
        }
        splat.release?.()
      }
      splats.length = 0
    } else if (this._incrementalMin >= 0) {
      const min = this._incrementalMin
      const max = this._incrementalMax

      this._incrementalMin = -1
      this._incrementalMax = -1

      for (let start = min; start <= max; start += this._intensity.chunkSize) {
        this._intensity.stageRange(this._store.data, start, max - start + 1)
        staged++
      }
    }

    if (!decay && staged === 0) return

    let target = this._rt!

    if (decay) {
      const back = this._ensureDecayTargets()

      this._decayPass!.set(
        this._rt!,
        back.source.width,
        back.source.height,
        // options.decay is the fraction LOST per frame; the shader
        // multiplies by the retention factor.
        1 - this._options.decay,
      )
      target = back

      // The decay mesh renders standalone and stays unparented. Parenting
      // it under _frame makes its draw silently no-op on WebGPU (the RT is
      // then wiped by clear:true every frame and the trail dies); the same
      // structure is fine on WebGL. See .agents/docs/gotchas.md.
      this._decayRenderOptions.container = this._decayPass!.mesh
      this._decayRenderOptions.target = target
      renderer.render(this._decayRenderOptions)
    }

    if (staged > 0) {
      this._setFrameChildren(false, true)
      this._frameRenderOptions.target = target
      this._frameRenderOptions.clear = this._rtDirty
      renderer.render(this._frameRenderOptions)
      this._rtDirty = false
      this._intensity.commitStaging()
    }

    if (decay) {
      // Ping-pong: the freshly written target becomes the displayed front.
      this._rtBack = this._rt
      this._rt = target
      this._colorize.setIntensity(target)
      this._decayFrame++
      this._compactDecayHistory()
    }
  }

  /** Toggles the frame group's children; they are never re-parented. */
  private _setFrameChildren(fullSplat: boolean, staged: boolean): void {
    this._intensity.root.renderable = fullSplat
    this._intensity.stagingRoot.renderable = staged
  }

  private _aggregateDecayAppend(dirtyMin: number, dirtyMax: number): void {
    const count = dirtyMax - dirtyMin + 1

    this._ensureAggregationOutput(count)

    const outCount = aggregatePoints(
      this._store.data.subarray(dirtyMin * 3),
      count,
      this._options.aggregationCellSize,
      this._aggOut,
      this._scratch,
      this._aggregationBounds,
    )

    this._pendingSplats.push({
      data: this._aggOut,
      count: outCount,
      append: true,
      end: this._store.count,
      release: null,
    })
    this._appendsSinceSync = true
  }

  /**
   * Rebuilds master splat buffers from the source history at the exact decay
   * age represented by the current front texture. Source weights are rebased
   * at the same time, which makes later radius, zoom and resize rebuilds
   * stable and gives streaming history a finite lifetime.
   */
  private _rebuildDecaySnapshot(): void {
    this._store.compactDecay(
      this._decayFrame,
      1 - this._options.decay,
      this._decayPruneThreshold(),
    )
    this._epoch++
    this._releasePending()
    this._aggTailStart = this._store.count
    this._appendsSinceSync = false

    let data = this._store.data
    let count = this._store.count

    if (this._options.aggregation && count > 0) {
      this._ensureAggregationOutput(count)
      count = aggregatePoints(
        data,
        count,
        this._options.aggregationCellSize,
        this._aggOut,
        this._scratch,
        this._aggregationBounds,
      )
      data = this._aggOut
    }

    this._intensity.write(data, count, 0, count - 1)
    this._updateAutoMax(data, count)
    this._syncColorizeVisibility()
    this._lastDecayCompactionFrame = this._decayFrame
  }

  private _compactDecayHistory(): void {
    if (
      this._decayFrame - this._lastDecayCompactionFrame <
      DECAY_COMPACTION_INTERVAL
    ) {
      return
    }

    this._store.compactDecay(
      this._decayFrame,
      1 - this._options.decay,
      this._decayPruneThreshold(),
    )
    this._lastDecayCompactionFrame = this._decayFrame
    this._aggTailStart = this._store.count
    this._syncColorizeVisibility()
  }

  private _decayPruneThreshold(): number {
    const encodedThreshold =
      this._format === "rgba8unorm" ? UNORM8_HALF_STEP : FLOAT16_MIN_SUBNORMAL

    return encodedThreshold / Math.max(this._intensity.weightScale, 1e-12)
  }

  private _ensureAggregationOutput(count: number): void {
    if (this._aggOut.length < count * 3) {
      this._aggOut = new Float32Array(count * 3)
    }
  }

  private _ensureDecayTargets(): RenderTexture {
    if (!this._rtBack) {
      this._rtBack = this._createTarget()
    }

    if (!this._decayPass) {
      this._decayPass = new DecayPass()
      // Deliberately NOT parented under _frame — see the comment in _render.
    }

    return this._rtBack
  }

  private _submitAggregation(start: number, append: boolean): void {
    const { aggregationCellSize } = this._options

    // Nothing new to aggregate (also guards a cursor left stale by paths
    // that bypassed _resetAggregationSync).
    if (this._store.count - start <= 0) return

    if (
      !this._aggregator &&
      !this._workerFailed &&
      this._options.worker !== false
    ) {
      const worker = createHeatmapWorker()

      if (worker) {
        this._aggregator = new WorkerAggregator(worker, () =>
          this._handleWorkerFailure(),
        )
      } else {
        this._workerFailed = true
      }
    }

    if (this._aggregator) {
      // The factory runs at send time (a queued pending job may run several
      // frames after submission): it reads the CURRENT tail cursor and
      // exposes the current store slice to WorkerAggregator, which copies it
      // once into a transferable buffer before returning from submit.
      const makeJob = () => {
        const jobStart = append ? this._aggTailStart : 0
        const count = this._store.count - jobStart

        if (count <= 0) return null

        return {
          data: this._store.data.subarray(jobStart * 3, (jobStart + count) * 3),
          count,
          cellSize: aggregationCellSize,
          width: this._options.width,
          height: this._options.height,
          end: this._store.count,
          epoch: this._epoch,
        }
      }

      this._aggregator.submit(makeJob, (out, outCount, end, epoch) => {
        if (epoch !== this._epoch) {
          // Store was replaced while this job was in flight — the result
          // describes a dataset that no longer exists. Return the buffer
          // to the pool and drop it.
          this._aggregator?.release(out.buffer as ArrayBuffer)

          return
        }

        // Advance coverage at landing time: the next job to send starts
        // here, so it neither loses nor re-aggregates this tail.
        this._aggTailStart = Math.max(this._aggTailStart, end)
        this._pendingResults.push({
          data: out,
          count: outCount,
          append,
          end,
          release: () => this._aggregator?.release(out.buffer as ArrayBuffer),
        })
      })

      return
    }

    const count = this._store.count - start

    this._ensureAggregationOutput(count)

    const outCount = aggregatePoints(
      this._store.data.subarray(start * 3),
      count,
      aggregationCellSize,
      this._aggOut,
      this._scratch,
      this._aggregationBounds,
    )

    const end = this._store.count
    const resultData = this._takeSyncResult(outCount)

    resultData.set(this._aggOut.subarray(0, outCount * 3))
    this._aggTailStart = Math.max(this._aggTailStart, end)
    this._pendingResults.push({
      // Copy out of the shared scratch buffer: a second sync submit in the
      // same frame (e.g. a full re-aggregation behind an append) needs an
      // independent result until both are drained.
      data: resultData,
      count: outCount,
      append,
      end,
      release: () => this._releaseSyncResult(resultData),
    })
  }

  private _takeSyncResult(count: number): Float32Array {
    const required = count * 3
    let bestIndex = -1
    let bestLength = Number.POSITIVE_INFINITY

    for (let index = 0; index < this._syncResultPool.length; index++) {
      const length = this._syncResultPool[index]!.length

      if (length >= required && length < bestLength) {
        bestIndex = index
        bestLength = length
      }
    }

    if (bestIndex >= 0) {
      const result = this._syncResultPool.splice(bestIndex, 1)[0]!

      if (result.length <= Math.max(required * 4, SYNC_RESULT_MIN_POINTS * 3)) {
        return result
      }
    }

    let capacity = SYNC_RESULT_MIN_POINTS

    while (capacity < count) capacity *= 2

    return new Float32Array(capacity * 3)
  }

  private _releaseSyncResult(result: Float32Array): void {
    if (this._syncResultPool.length < SYNC_RESULT_POOL_LIMIT) {
      this._syncResultPool.push(result)

      return
    }

    let largestIndex = 0

    for (let index = 1; index < this._syncResultPool.length; index++) {
      if (
        this._syncResultPool[index]!.length >
        this._syncResultPool[largestIndex]!.length
      ) {
        largestIndex = index
      }
    }

    if (result.length < this._syncResultPool[largestIndex]!.length) {
      this._syncResultPool[largestIndex] = result
    }
  }

  private _applyPendingResult(): void {
    if (this._pendingResults.length === 0) return

    const results = this._pendingResults

    for (const result of results) {
      if (result.append) {
        // Incremental: splat additively onto the current field in _render
        // (which owns the renderer), then release the buffer there. The
        // master chunk buffers intentionally stay stale — marked so the
        // next full-splat trigger re-aggregates the whole store instead.
        this._pendingSplats.push(result)
        this._appendsSinceSync = true

        // With decay the field is transient: freeze the domain to avoid
        // pumping the colors of the whole field on every batch. Otherwise
        // re-estimate over the full store, throttled off the hot path.
        if (this._options.decay === 0) {
          this._updateAutoMaxThrottled()
        }

        continue
      }

      // A full re-aggregation covers every append that landed before it
      // (the worker is FIFO), so those queued append splats would be
      // double-counted — drop them.
      for (const splat of this._pendingSplats) splat.release?.()
      this._pendingSplats.length = 0

      this._intensity.write(
        result.data,
        result.count,
        0,
        Math.max(0, result.count - 1),
      )
      this._appendsSinceSync = false
      // Normalize against what is actually splatted: aggregation
      // concentrates cell weights at centroids, so the aggregated peak sits
      // above the raw one. Must run before release() returns the worker
      // buffer to the pool.
      this._updateAutoMax(result.data, result.count)
      result.release?.()
      this._fullSplatNeeded = true
    }
    results.length = 0
  }

  private _handleWorkerFailure(): void {
    const aggregator = this._aggregator

    this._aggregator = null
    this._workerFailed = true
    aggregator?.dispose()
    this._resetAggregationSync()

    if (!this.destroyed && this._store.count > 0) {
      this._appendsSinceSync = true
      this._fullSplatNeeded = true
    }
  }

  private _updateAutoMaxThrottled(interval: number = 250): void {
    if (this._options.maxIntensity !== "auto") return

    const now = performance.now()
    const dueAt = this._lastAutoMaxEstimate + interval

    if (now < dueAt) {
      this._autoMaxPending = true
      this._autoMaxDueAt =
        this._autoMaxDueAt === 0 ? dueAt : Math.min(this._autoMaxDueAt, dueAt)
      return
    }

    this._updateAutoMax()
  }

  private _trackIncremental(dirtyMin: number, dirtyMax: number): void {
    if (this._incrementalMin < 0) {
      this._incrementalMin = dirtyMin
      this._incrementalMax = dirtyMax
    } else {
      this._incrementalMin = Math.min(this._incrementalMin, dirtyMin)
      this._incrementalMax = Math.max(this._incrementalMax, dirtyMax)
    }
  }

  private _updateAutoMax(
    data: Float32Array = this._store.data,
    count: number = this._store.count,
  ): void {
    if (this._options.maxIntensity !== "auto") return

    this._lastAutoMaxEstimate = performance.now()
    this._autoMaxPending = false
    this._autoMaxDueAt = 0
    this._applyMaxIntensity(
      estimateMaxIntensity(
        data,
        count,
        this._intensity.radius,
        this._scratch,
        this._aggregationBounds,
      ),
    )
  }

  private _applyMaxIntensity(value: number): void {
    this._maxIntensity = Math.max(1e-6, value)

    if (this._format === "rgba8unorm") {
      // Unorm targets clamp at 1, so weights are pre-scaled and the filter
      // normalizes against 1 instead.
      this._intensity.weightScale = 1 / this._maxIntensity
      this._colorize.max = 1
      this._fullSplatNeeded = true
    } else {
      this._colorize.max = this._maxIntensity
    }
  }

  private _syncRadius(): void {
    this._intensity.radius = this._options.radius / this._zoom
  }

  private _rebuildLut(): void {
    buildLutData(
      this._options.gradient,
      this._options.minOpacity,
      this._lutData,
    )
    ;(this._colorize.resources.uLut as TextureSource).update()
  }

  private _initTargets(renderer: Renderer): void {
    this._format = detectAccumulationFormat(renderer)
    this._rt = this._createTarget()
    this._rtDirty = true
    this._colorize.setIntensity(this._rt)
    this._colorize.resize(this._options.width, this._options.height)
    this._syncColorizeVisibility()
    this._intensity.root.scale.set(this._resolutionScale)
    this._intensity.stagingRoot.scale.set(this._resolutionScale)

    if (this._format === "rgba8unorm") {
      this._applyMaxIntensity(this._maxIntensity)
    }
  }

  private _resizeTargets(): void {
    if (!this._rt) return

    const previousRt = this._rt
    const previousRtBack = this._rtBack

    // The colorize and decay bind groups subscribe to their texture sources.
    // Pixi destroys a bind group when a bound source is destroyed, so release
    // the decay pass and bind the new front target before retiring either old
    // ping-pong target.
    this._decayPass?.destroy()
    this._decayPass = null
    this._rt = this._createTarget()
    this._rtBack = null
    this._rtDirty = true
    this._colorize.setIntensity(this._rt)
    this._colorize.resize(this._options.width, this._options.height)
    this._syncColorizeVisibility()
    this._intensity.root.scale.set(this._resolutionScale)
    this._intensity.stagingRoot.scale.set(this._resolutionScale)

    previousRt.destroy(true)
    previousRtBack?.destroy(true)
  }

  private _createTarget(): RenderTexture {
    return RenderTexture.create({
      width: Math.max(
        1,
        Math.round(this._options.width * this._resolutionScale),
      ),
      height: Math.max(
        1,
        Math.round(this._options.height * this._resolutionScale),
      ),
      format: this._format,
      alphaMode: "no-premultiply-alpha",
      scaleMode: "linear",
    })
  }
}
