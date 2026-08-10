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
  accumulationWeightScale,
  aggregatePoints,
  aggregatePointsContinuous,
  createAggregationScratch,
  estimateRenderedMaxIntensity,
} from "./data/aggregate"
import { PersistentGridAccumulator } from "./data/persistent-grid"
import { PointStore } from "./data/point-store"
import { createHeatmapWorker, WorkerAggregator } from "./data/worker/bridge"
import { DecayPass } from "./decay"
import { buildLutData, createGradientTexture, LUT_SIZE } from "./gradient"
import { IntensityPass } from "./intensity/IntensityPass"
import { WebgpuDensityAccelerator } from "./intensity/webgpu/DensityAccelerator"
import {
  AUTO_INTERACTION_SETTLE_MS,
  selectAdaptiveToneMappingExponent,
  selectAutoOptimization,
} from "./optimization"
import {
  assertFinite,
  assertPositiveFinite,
  assertUnitInterval,
  resolveOptions,
} from "./types"
import { ensureWebgpuPipelineFormats } from "./webgpu-pipeline-format"

import type {
  AggregationBounds,
  AggregationScratch,
  AggregationStats,
} from "./data/aggregate"
import type {
  AggregationStrategy,
  AutoMaxCalibrationRequest,
  AutoMaxCalibrationResult,
  AutoMaxCalibrationSample,
} from "./data/worker/protocol"
import type { WebgpuGatherStats } from "./intensity/webgpu/TiledDensityPass"
import type {
  HeatmapGradient,
  HeatmapAccumulationPrecision,
  HeatmapDensityEngine,
  HeatmapLayerOptions,
  HeatmapOptimizationProfile,
  HeatmapOptimizationStrategy,
  HeatmapPoint,
  HeatmapTrustedRawOptions,
  ResolvedHeatmapLayerOptions,
} from "./types"

type AccumulationFormat = "r32float" | "r16float" | "r8unorm"
type ReleaseFn = () => void

const DECAY_COMPACTION_INTERVAL = 60
const FLOAT32_MIN_SUBNORMAL = 2 ** -149
const FLOAT16_MIN_SUBNORMAL = 2 ** -24
const UNORM8_HALF_STEP = 0.5 / 255
const SYNC_RESULT_POOL_LIMIT = 4
const SYNC_RESULT_MIN_POINTS = 1024
const AUTO_MAX_SETTLE_MS = 150
const AUTO_MAX_EXACT_ZOOM_POINT_LIMIT = 1_024
const AGGREGATION_REBASE_IDLE_MS = 500
const AGGREGATION_REBASE_TAIL_RATIO = 0.05
const AGGREGATION_REBASE_MIN_TAIL_POINTS = 1_024
const AGGREGATION_REBASE_BATCH_LIMIT = 32
const AGGREGATION_REBASE_MAX_INTERVAL_MS = 5_000
const ZOOM_AGGREGATION_INTERVAL_MS = 16
const AUTO_MAX_SAMPLE_LIMIT = 128
const AUTO_MAX_CALIBRATION_RADIUS_RATIOS = [0.25, 0.5, 2, 4] as const
const AUTO_MAX_BOUNDED_CALIBRATION_SAMPLE_LIMIT = 9
const AUTO_MAX_TRANSITION_MS = 120
const AUTO_MAX_TRANSITION_EPSILON = 0.001
const RADIUS_FOLLOWING_RAW_POINT_LIMIT = 12_000
const RADIUS_FOLLOWING_CONTINUOUS_POINT_LIMIT = 20_000

interface AutoMaxSample {
  snapshotKey: string
  radius: number
  value: number
}

interface RenderSnapshotIdentity {
  sourceVersion: number
  generation: number
  configKey: string
  effectiveStrategy: AggregationStats["effectiveStrategy"] | "composite"
  coveredEnd: number
}

interface AutoMaxSource {
  data: Float32Array
  count: number
  snapshotKey: string
  final: boolean
}

interface AggregationIdentity {
  generation: number
  sourceVersion: number
  configKey: string
}

interface SplatResult {
  data: Float32Array
  count: number
  append: boolean
  strategy: AggregationStrategy
  stats: AggregationStats
  calibration: AutoMaxCalibrationResult | null
  preserveAutoMaxSamples: boolean
  /** Cell size used to build this result, for matching zoom refinements. */
  aggregationCellSize: number
  /** store.count captured at submit time — the tail cursor this job covers. */
  start: number
  end: number
  release: ReleaseFn | null
}

type PendingResult = AggregationIdentity & SplatResult

function detectAccumulationFormat(
  renderer: Renderer,
  precision: HeatmapAccumulationPrecision,
): AccumulationFormat {
  const gl = (renderer as {
    gl?: { getExtension?: (name: string) => unknown }
  }).gl

  if (gl !== undefined) {
    const extensions = (renderer as {
      context?: { extensions?: { colorBufferFloat?: unknown } }
    }).context?.extensions

    if (!extensions?.colorBufferFloat) return "r8unorm"

    const floatBlend = gl.getExtension?.("EXT_float_blend")
    const floatLinear = gl.getExtension?.("OES_texture_float_linear")

    if (precision === "high" && floatBlend && floatLinear) {
      return "r32float"
    }

    return "r16float"
  }

  const deviceFeatures = (renderer as {
    gpu?: {
      device?: {
        features?: { has: (feature: string) => boolean }
      }
    }
  }).gpu?.device?.features

  if (
    precision === "high" &&
    deviceFeatures?.has("float32-blendable") &&
    deviceFeatures.has("float32-filterable")
  ) {
    return "r32float"
  }

  // r16float is renderable and blendable in core WebGPU.
  return "r16float"
}

export class HeatmapLayer extends Container {
  private _options: ResolvedHeatmapLayerOptions
  private readonly _aggregationCellSizeFollowsRadius: boolean
  private readonly _autoControlsAggregation: boolean
  private readonly _autoControlsResolution: boolean
  private readonly _store = new PointStore()
  private readonly _persistentGrid: PersistentGridAccumulator | null
  private readonly _intensity: IntensityPass
  private readonly _webgpuDensity = new WebgpuDensityAccelerator()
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
  private _optimizationInteractionUntil = 0
  private _optimizationTransformInitialized = false
  private _optimizationTransformA = 0
  private _optimizationTransformB = 0
  private _optimizationTransformC = 0
  private _optimizationTransformD = 0
  private _optimizationTransformTx = 0
  private _optimizationTransformTy = 0

  private _rt: RenderTexture | null = null
  private _rtBack: RenderTexture | null = null
  private _lutTexture: Texture
  private _format: AccumulationFormat = "r16float"
  private _densityEngine: HeatmapDensityEngine = "raster"
  private _optimizationStrategy: HeatmapOptimizationStrategy = "manual"
  private _toneMappingExponent = 1
  private _resolutionScale = 1
  private _zoom = 1
  private _maxIntensity: number
  private _autoMaxAnchorRadius: number
  private _autoMaxAnchorValue: number
  private _autoMaxFloor = 1
  private _autoMaxCeiling = Number.POSITIVE_INFINITY
  private readonly _autoMaxSamples: AutoMaxSample[] = []
  private _renderSnapshotIdentity: RenderSnapshotIdentity | null = null
  private _renderSnapshotFinal = true
  private _renderSnapshotTotalWeight = 0
  private _renderSnapshotMinWeight = 0
  private _autoMaxSnapshotKey = ""
  private _autoMaxAnchorSnapshotKey = ""
  /**
   * Final snapshots contribute to one source-scoped zoom trajectory. It
   * spans aggregation LOD keys for the same source while snapshot-keyed
   * calibration remains isolated in `_autoMaxSamples`.
   */
  private _autoMaxTrajectoryKey = ""
  private _autoMaxZoomPending = false
  private _autoMaxZoomDueAt = 0
  private _autoMaxTransitionStartValue = 0
  private _autoMaxTransitionTargetValue = 0
  private _autoMaxTransitionStartAt = 0
  private _autoMaxTransitionEndAt = 0
  private _aggregationZoomPending = false
  private _aggregationZoomDueAt = 0
  /** Start time of the latest frame-cadenced zoom aggregation. */
  private _lastZoomAggregationAt = Number.NEGATIVE_INFINITY
  private _preserveAutoMaxOnNextFullAggregation = false
  private _fullAggregationPending = false
  private _autoMaxSource = new Float32Array(0)
  private _autoMaxSourceCount = 0
  private _autoMaxSourceComplete = false
  private _autoMaxSourceSnapshotKey = ""
  private _autoMaxSourceFinal = true
  private _aggOut = new Float32Array(0)
  private readonly _syncResultPool: Float32Array[] = []
  private _decayFrame = 0
  private _lastDecayCompactionFrame = 0
  private _resourcesDestroyed = false

  private _fullSplatNeeded = true
  private _incrementalMin = -1
  private _incrementalMax = -1
  /**
   * Aggregation results that have landed through the worker callback or sync
   * path and will be applied at the next frame boundary. Each result retains
   * its own range metadata and buffer until that boundary.
   */
  private readonly _pendingResults: PendingResult[] = []
  /** Append results drained this frame, waiting to be splatted in _render. */
  private readonly _pendingSplats: SplatResult[] = []
  private _appendsSinceSync = false
  /**
   * Points below this index are covered by an applied aggregation result;
   * append aggregation jobs start here so work accumulated during worker
   * backpressure remains covered. Frame-boundary application advances the
   * cursor before rendering, and the desired end retains any later source
   * tail.
   */
  private _aggTailStart = 0
  /** Current store end that aggregation must eventually cover. */
  private _aggregationDesiredEnd = 0
  /** A mutation arrived while matching aggregation work could not run. */
  private _aggregationNeedsResubmit = false
  /** Idle deadline for reconciling incremental batches into one full field. */
  private _aggregationRebaseDueAt = 0
  private _aggregationAppendBatches = 0
  private _aggregationTailPoints = 0
  private _lastFullAggregationAt = 0
  private _persistentFlushedPointCount = 0
  /** Current continuous snapshot already contains the exact raw source. */
  private _continuousResultIsRaw = false
  /** Dataset identity; tail appends retain it, wholesale replacement bumps it. */
  private _sourceVersion = 0
  /** Aggregation configuration identity for cell/bounds/strategy changes. */
  private _aggregationGeneration = 0
  private _rtDirty = true
  private _targetResizePending = false
  private _masterSplatBuffersStale = false
  /** Zoom replacements may re-splat a complete prior master at current radius. */
  private _resplatAggregationMasterWhilePending = false
  private _autoZoom = true
  private _lastAutoMaxEstimate = Number.NEGATIVE_INFINITY
  private _autoMaxPending = false
  private _autoMaxDueAt = 0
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
    const aggregateStorage = options.pointStorage === "aggregate"

    this._aggregationCellSizeFollowsRadius =
      !aggregateStorage && options.aggregationCellSize === undefined
    this._autoControlsAggregation =
      !aggregateStorage &&
      options.optimization === "auto" &&
      options.aggregation === undefined
    this._autoControlsResolution =
      options.optimization === "auto" && options.resolution === undefined
    this._options = resolveOptions(options)
    this._persistentGrid =
      this._options.pointStorage === "aggregate"
        ? new PersistentGridAccumulator({
            width: this._options.width,
            height: this._options.height,
            cellSize: this._options.aggregationCellSize,
          })
        : null
    this._optimizationStrategy =
      this._options.optimization === "auto" ? "adaptive-throughput" : "manual"
    this._zoom = this._clampZoom(1)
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
    })
    this.addChild(this._colorize.mesh)
    this._colorize.mesh.renderable = false

    if (this._options.resolution === "adaptive") {
      this._adaptive = new AdaptiveResolution()
    } else {
      this._resolutionScale = this._options.resolution
    }

    this._syncRadius()
    this._autoMaxAnchorRadius = this._intensity.radius
    this._autoMaxAnchorValue = this._maxIntensity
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

  /** Current effective decisions made by manual or automatic optimization. */
  get optimizationProfile(): HeatmapOptimizationProfile {
    return {
      mode: this._options.optimization,
      strategy: this._optimizationStrategy,
      accumulationPrecision: this._options.accumulationPrecision,
      maxIntensity: this._options.maxIntensity,
      toneMapping: this._options.toneMapping,
      toneMappingExponent: this._toneMappingExponent,
      aggregation: this._options.aggregation,
      resolution: this._options.resolution,
      worker: this._options.worker,
      pointStorage: this._options.pointStorage,
      webgpuDensity: this._options.webgpuDensity,
    }
  }

  /** Number of accepted source points represented by the current field. */
  get pointCount(): number {
    return this._persistentGrid?.pointCount ?? this._store.count
  }

  /** Sum of the positive point weights represented by the current field. */
  get totalWeight(): number {
    return this._persistentGrid?.totalWeight ?? this._store.totalWeight
  }

  /** Number of GPU splat records retained for a full field rebuild. */
  get renderPointCount(): number {
    return this._store.count
  }

  /** CPU bytes retained by aggregate point storage, or null in retained mode. */
  get aggregateStorageBytes(): number | null {
    return this._persistentGrid?.memoryBytes ?? null
  }

  /** Aggregation grid size currently applied to the source data. */
  get aggregationCellSize(): number {
    return this._options.aggregationCellSize
  }

  /** Numeric normalization domain currently applied by the colorize pass. */
  get maxIntensity(): number {
    return this._maxIntensity
  }

  /** Effective kernel-compensation zoom after minZoom/maxZoom clamping. */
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

  /** Density-field implementation used by the latest complete frame. */
  get densityEngine(): HeatmapDensityEngine {
    return this._densityEngine
  }

  /** Dispatch and fallback counters for the optional WebGPU gather path. */
  get webgpuGatherStats(): WebgpuGatherStats {
    return this._webgpuDensity.stats
  }

  setPoints(points: HeatmapPoint[]): void {
    if (this._persistentGrid) {
      this._replacePersistentPoints(points)

      return
    }

    this._store.setPoints(points, this._decayFrame)
    this._finishRetainedReplacement()
  }

  /**
   * Replaces the dataset from interleaved `(x, y, weight)` triples. This
   * validated path copies the active finite coordinates and finite,
   * non-negative weights into retained storage.
   */
  setRaw(
    points: Float32Array,
    count: number = Math.floor(points.length / 3),
  ): void {
    if (this._persistentGrid) {
      this._replacePersistentRaw(points, count)

      return
    }

    this._store.setRaw(points, count, this._decayFrame)
    this._finishRetainedReplacement()
  }

  /**
   * Replaces retained data by borrowing caller-validated interleaved triples.
   * Ingestion performs O(1) structural checks and uses the supplied weight
   * statistics. Every adopted record has finite Float32 coordinates and a
   * strictly positive finite Float32 weight.
   *
   * Treat the array as layer-owned between calls. A streaming producer may
   * mutate it immediately before the next `setRawTrusted()` call. This path
   * requires retained point storage and decay 0.
   */
  setRawTrusted(points: Float32Array, options: HeatmapTrustedRawOptions): void {
    if (this._persistentGrid) {
      throw new RangeError("setRawTrusted requires pointStorage 'retained'")
    }
    if (this._options.decay !== 0) {
      throw new RangeError("setRawTrusted requires decay 0")
    }

    this._store.setRawTrusted(points, options)
    this._finishRetainedReplacement()
  }

  private _finishRetainedReplacement(): void {
    this._syncToneMapping()
    this._applyAutoOptimizationForReplacement()
    this._sourceVersion++
    this._resetAggregationSync()
    this._fullSplatNeeded = true
    if (this._store.count === 0) {
      this._prepareEmptyField()
    } else {
      this._syncColorizeVisibility()
    }
  }

  addPoint(point: HeatmapPoint): void {
    if (this._persistentGrid) {
      this._persistentGrid.addPoints([point])

      return
    }

    const previousStrategy = this._aggregationStrategy()
    const previousCount = this._store.count
    const bornFrame =
      this._options.decay > 0 && !this._fullSplatNeeded
        ? this._decayFrame + 1
        : this._decayFrame

    this._store.addPoint(point, bornFrame)
    this._finishRetainedAppend(previousStrategy, previousCount)
  }

  private _finishRetainedAppend(
    previousStrategy: AggregationStrategy,
    previousCount: number,
  ): void {
    if (this._store.count === previousCount) return
    this._syncToneMapping()
    this._continuousResultIsRaw = false
    if (
      this._options.aggregation &&
      previousStrategy !== this._aggregationStrategy()
    ) {
      this._resetAggregationSync()
      this._fullSplatNeeded = true
      this._syncColorizeVisibility()

      return
    }
    if (this._options.aggregation && this._options.decay === 0) {
      this._resplatAggregationMasterWhilePending = false
      this._aggregationDesiredEnd = this._store.count
      this._aggregationNeedsResubmit = true
      if (this._aggregationStrategy() !== "raw") {
        this._aggregationRebaseDueAt =
          performance.now() + AGGREGATION_REBASE_IDLE_MS
      }
    }
    this._clearAutoMaxSamples()
    this._autoMaxSourceComplete = false
    this._syncColorizeVisibility()
  }

  addPoints(points: readonly HeatmapPoint[]): void
  addPoints(points: Float32Array, count?: number): void
  addPoints(
    points: readonly HeatmapPoint[] | Float32Array,
    count?: number,
  ): void {
    if (this._persistentGrid) {
      if (points instanceof Float32Array) {
        this._persistentGrid.addRaw(points, count)
      } else {
        this._persistentGrid.addPoints(points)
      }

      return
    }

    const previousStrategy = this._aggregationStrategy()
    const previousCount = this._store.count
    const bornFrame =
      this._options.decay > 0 && !this._fullSplatNeeded
        ? this._decayFrame + 1
        : this._decayFrame

    if (points instanceof Float32Array) {
      this._store.addRaw(points, count, bornFrame)
    } else {
      this._store.addPoints(points, bornFrame)
    }
    this._finishRetainedAppend(previousStrategy, previousCount)
  }

  clear(): void {
    this._persistentGrid?.clear()
    this._persistentFlushedPointCount = 0
    this._store.clear()
    this._syncToneMapping()
    this._sourceVersion++
    this._resetAggregationSync()
    this._prepareEmptyField()
  }

  private _prepareEmptyField(): void {
    this._intensity.clear()
    this._clearRenderSnapshot()
    this._clearAutoMaxSource()
    this._masterSplatBuffersStale = false
    this._resplatAggregationMasterWhilePending = false
    this._incrementalMin = -1
    this._incrementalMax = -1
    this._fullSplatNeeded = true
    this._colorize.mesh.renderable = false
    if (this._options.maxIntensity === "auto") {
      this._autoMaxCeiling = 1
      this._setAutoMaxAnchor(1)
    }
  }

  private _replacePersistentPoints(points: readonly HeatmapPoint[]): void {
    const grid = this._persistentGrid!

    grid.setPoints(points)
    this._store.clear()
    this._persistentFlushedPointCount = 0
    this._sourceVersion++
    this._resetAggregationSync()
    this._fullSplatNeeded = true
    this._masterSplatBuffersStale = true
    if (grid.pointCount === 0) this._prepareEmptyField()
  }

  private _replacePersistentRaw(points: Float32Array, count: number): void {
    const grid = this._persistentGrid!

    grid.setRaw(points, count)
    this._store.clear()
    this._persistentFlushedPointCount = 0
    this._sourceVersion++
    this._resetAggregationSync()
    this._fullSplatNeeded = true
    this._masterSplatBuffersStale = true
    if (grid.pointCount === 0) this._prepareEmptyField()
  }

  private _applyAutoOptimizationForReplacement(): void {
    if (this._options.optimization !== "auto") return

    const decision = selectAutoOptimization({
      pointCount: this._store.count,
      minZoom: this._options.minZoom,
      maxZoom: this._options.maxZoom,
      instanceChunkSize: this._intensity.chunkSize,
    })

    this._optimizationStrategy = decision.strategy
    if (this._autoControlsAggregation) {
      this._options.aggregation = decision.aggregation
    }
    if (
      this._autoControlsResolution &&
      this._options.resolution !== decision.resolution
    ) {
      this._options.resolution = decision.resolution
      this._adaptive =
        decision.resolution === "adaptive" ? new AdaptiveResolution() : null
      const nextScale =
        decision.resolution === "adaptive" ? 1 : decision.resolution

      if (nextScale !== this._resolutionScale) {
        this._resolutionScale = nextScale
        this._targetResizePending = this._rt !== null
      }
    }
  }

  private _syncColorizeVisibility(): void {
    this._colorize.mesh.renderable = this._rt !== null && this._store.count > 0
  }

  private _syncToneMapping(): void {
    this._toneMappingExponent =
      this._options.toneMapping === "adaptive"
        ? selectAdaptiveToneMappingExponent(
            this._maxIntensity,
            this._store.geometricMeanWeight,
          )
        : 1
    this._colorize.toneMappingExponent = this._toneMappingExponent
  }

  /**
   * Resets aggregation coverage and invalidates results from earlier source
   * or configuration generations. `_aggTailStart` and
   * `_aggregationDesiredEnd` always index into the current dataset.
   */
  private _resetAggregationSync(): void {
    this._aggregationGeneration++
    this._releasePending()
    this._clearAutoMaxSource()
    this._clearAutoMaxSamples()
    this._autoMaxPending = false
    this._autoMaxDueAt = 0
    this._aggregationZoomPending = false
    this._aggregationZoomDueAt = 0
    this._lastZoomAggregationAt = Number.NEGATIVE_INFINITY
    this._preserveAutoMaxOnNextFullAggregation = false
    this._fullAggregationPending = false
    this._aggTailStart = 0
    this._aggregationDesiredEnd = this._store.count
    this._aggregationNeedsResubmit = this._store.count > 0
    this._aggregationRebaseDueAt = 0
    this._aggregationAppendBatches = 0
    this._aggregationTailPoints = 0
    this._lastFullAggregationAt = 0
    this._continuousResultIsRaw = false
    this._appendsSinceSync = false
    this._resplatAggregationMasterWhilePending = false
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
   * the uniform scale of its own worldTransform every update(), so nesting
   * it inside a pixi-viewport or uniformly scaled/rotated parent keeps the
   * on-screen density stable.
   * With `maxIntensity: "auto"` the normalization follows the radius change
   * too (throttled while the zoom is moving).
   * Calling setZoom() switches off that tracking and pins the zoom manually.
   * Configured minZoom/maxZoom bounds apply to both tracked and pinned values.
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
    const effectiveZoom = this._clampZoom(zoom)

    if (effectiveZoom === this._zoom) return

    this._zoom = effectiveZoom
    const aggregationCellChanged = this._syncRadius()
    const now = performance.now()
    const hasCachedSample = this._rescaleAutoMaxForRadius()

    if (this._options.optimization === "auto") {
      this._optimizationInteractionUntil = now + AUTO_INTERACTION_SETTLE_MS
    }
    if (this._options.maxIntensity === "auto") {
      if (hasCachedSample) {
        this._autoMaxZoomPending = false
        this._autoMaxZoomDueAt = 0
      } else {
        this._autoMaxZoomPending = true
        this._autoMaxZoomDueAt = now + AUTO_MAX_SETTLE_MS
      }
    }
    if (
      aggregationCellChanged &&
      this._options.aggregation &&
      this._store.count > 0 &&
      !this._store.dirty &&
      !this._continuousResultIsRaw &&
      this._aggregationStrategy() !== "raw"
    ) {
      this._deferZoomAggregation(now)
    }
    this._fullSplatNeeded = true
  }

  private _clampZoom(zoom: number): number {
    let effectiveZoom = zoom

    if (this._options.minZoom !== undefined) {
      effectiveZoom = Math.max(this._options.minZoom, effectiveZoom)
    }
    if (this._options.maxZoom !== undefined) {
      effectiveZoom = Math.min(this._options.maxZoom, effectiveZoom)
    }

    return effectiveZoom
  }

  /**
   * The auto max comes from the hottest kernel-weighted neighborhood, and
   * its growth rate reflects the dataset's spatial dimension. Bounded zoom
   * ranges seed up to nine exact samples spanning both configured endpoints.
   * Unbounded ranges seed quarter, half, current, double, and quadruple radii.
   * Calibrated final sources with up to 1,024 splats follow the exact peak
   * throughout a zoom gesture. Larger covered bounded sources use final log-log
   * interpolation. Out-of-range and unbounded unseen radii use prediction
   * followed by a debounced refined sample. Cached radii restore their exact
   * domain immediately. The strongest splat and total positive weight form
   * physical lower and upper bounds.
   */
  private _rescaleAutoMaxForRadius(): boolean {
    if (this._options.maxIntensity !== "auto") return false

    const radius = this._intensity.radius
    const snapshotKey = this._autoMaxSnapshotKey
    const exactSource = this._getAutoMaxSource()
    const configuredRange = this._configuredAutoMaxRadiusRange()

    if (
      configuredRange &&
      radius >= configuredRange.min &&
      radius <= configuredRange.max &&
      exactSource?.final &&
      exactSource.count > 0 &&
      exactSource.count <= AUTO_MAX_EXACT_ZOOM_POINT_LIMIT &&
      exactSource.snapshotKey === snapshotKey &&
      this._autoMaxAnchorSnapshotKey === snapshotKey
    ) {
      this._applyMaxIntensity(
        Math.max(
          this._autoMaxFloor,
          this._estimateMaxIntensity(
            exactSource.data,
            exactSource.count,
            radius,
          ),
        ),
      )

      return true
    }

    const sample = this._renderSnapshotFinal
      ? this._findAutoMaxSample(radius, snapshotKey)
      : null

    if (sample) {
      this._applyMaxIntensity(sample.value)

      return true
    }

    const trajectorySample = this._findAutoMaxSample(
      radius,
      this._autoMaxTrajectoryKey,
    )

    if (trajectorySample) {
      this._applyMaxIntensity(trajectorySample.value)

      return true
    }

    if (
      this._autoMaxTrajectoryKey &&
      this._autoMaxSamples.some(
        (entry) => entry.snapshotKey === this._autoMaxTrajectoryKey,
      )
    ) {
      this._applyMaxIntensity(
        this._predictAutoMax(radius, this._autoMaxTrajectoryKey),
      )

      return this._configuredAutoMaxTrajectoryCovers(
        radius,
        this._autoMaxTrajectoryKey,
      )
    }

    if (
      !snapshotKey ||
      this._autoMaxAnchorSnapshotKey !== snapshotKey ||
      this._autoMaxAnchorRadius <= 0
    ) {
      return false
    }

    this._applyMaxIntensity(this._predictAutoMax(radius, snapshotKey))

    return this._configuredAutoMaxTrajectoryCovers(radius, snapshotKey)
  }

  /**
   * Follows the current global scale (column length — rotation-invariant, so
   * viewport rotation never disturbs it). `getGlobalTransform` resolves a
   * parent transform changed immediately before the renderer's prerender
   * runner; `worldTransform` still contains the previous frame at that point.
   * Runs every update; a >0.1% relative change triggers a zoom re-splat.
   */
  private _trackWorldZoom(): void {
    if (!this._autoZoom) return

    const t = this.parent
      ? this.getGlobalTransform(this._viewTransform)
      : this.worldTransform
    this._trackOptimizationInteraction(t)
    const scale = Math.sqrt(t.a * t.a + t.b * t.b)

    if (scale > 0 && Math.abs(scale - this._zoom) / this._zoom > 0.001) {
      this._setZoom(scale)
    }
  }

  private _trackOptimizationInteraction(transform: Matrix): void {
    if (this._options.optimization !== "auto") return

    const changed =
      this._optimizationTransformInitialized &&
      (Math.abs(transform.a - this._optimizationTransformA) > 1e-6 ||
        Math.abs(transform.b - this._optimizationTransformB) > 1e-6 ||
        Math.abs(transform.c - this._optimizationTransformC) > 1e-6 ||
        Math.abs(transform.d - this._optimizationTransformD) > 1e-6 ||
        Math.abs(transform.tx - this._optimizationTransformTx) > 1e-4 ||
        Math.abs(transform.ty - this._optimizationTransformTy) > 1e-4)

    this._optimizationTransformInitialized = true
    this._optimizationTransformA = transform.a
    this._optimizationTransformB = transform.b
    this._optimizationTransformC = transform.c
    this._optimizationTransformD = transform.d
    this._optimizationTransformTx = transform.tx
    this._optimizationTransformTy = transform.ty
    if (changed) {
      this._optimizationInteractionUntil =
        performance.now() + AUTO_INTERACTION_SETTLE_MS
    }
  }

  setRadius(radius: number): void {
    assertPositiveFinite("radius", radius)
    if (radius === this._options.radius) return

    this._options.radius = radius
    const aggregationCellChanged = this._syncRadius()
    const now = performance.now()

    this._rescaleAutoMaxForRadius()
    if (
      this._options.aggregation &&
      this._store.count > 0 &&
      aggregationCellChanged &&
      !this._continuousResultIsRaw &&
      this._aggregationStrategy() !== "raw"
    ) {
      this._resetAggregationSync()
      this._appendsSinceSync = true
    } else {
      this._deferAutoMaxUntil(now + AUTO_MAX_SETTLE_MS)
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
    const wasAuto = this._options.maxIntensity === "auto"

    if (typeof maxIntensity === "number") {
      assertPositiveFinite("maxIntensity", maxIntensity)
    }
    this._options.maxIntensity = maxIntensity

    if (maxIntensity !== "auto") {
      this._applyMaxIntensity(maxIntensity)
      this._autoMaxPending = false
      this._autoMaxDueAt = 0
      this._clearAutoMaxSource()
      this._clearAutoMaxSamples()
    } else {
      if (!wasAuto) this._setAutoMaxAnchor(this._maxIntensity)

      if (
        this._options.aggregation &&
        this._store.count > 0 &&
        !this._continuousResultIsRaw &&
        this._aggregationStrategy() !== "raw"
      ) {
        this._resetAggregationSync()
        this._appendsSinceSync = true
        this._fullSplatNeeded = true
      } else {
        this._updateAutoMax()
      }
    }
  }

  resize(width: number, height: number): void {
    assertPositiveFinite("width", width)
    assertPositiveFinite("height", height)
    if (width === this._options.width && height === this._options.height) return
    if (this._persistentGrid) {
      throw new RangeError(
        "pointStorage 'aggregate' uses fixed dimensions; create a new layer for different dimensions",
      )
    }

    this._options.width = width
    this._options.height = height
    this._aggregationBounds.width = width
    this._aggregationBounds.height = height
    if (
      this._options.aggregation &&
      this._store.count > 0 &&
      !this._continuousResultIsRaw &&
      this._aggregationStrategy() === "continuous"
    ) {
      this._resetAggregationSync()
      this._appendsSinceSync = true
    }
    this._targetResizePending = this._rt !== null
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
      this._clearAutoMaxSource(true)
      this._syncResultPool.length = 0
      this._aggregator?.dispose()
      this._aggregator = null
      this._intensity.destroy()
      this._webgpuDensity.destroy()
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

    this._flushPersistentPoints()
    this._trackWorldZoom()

    if (
      this._adaptive &&
      frameMs > 0 &&
      (this._options.optimization !== "auto" ||
        now >= this._optimizationInteractionUntil)
    ) {
      const scale = this._adaptive.update(frameMs)

      if (scale !== this._resolutionScale) {
        const aggregationReplacementPending =
          this._options.aggregation &&
          (this._aggregationZoomPending ||
            this._fullAggregationPending ||
            this._appendsSinceSync)

        if (aggregationReplacementPending) {
          // A resize binds a fresh, empty RT to the colorize mesh. Keep the
          // populated target live until the replacement aggregation has
          // landed and splatted, then switch resolution atomically.
          this._fullSplatNeeded = true
        } else {
          this._resolutionScale = scale
          this._resizeTargets()
          this._fullSplatNeeded = true
        }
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
      } else if (
        this._options.aggregation &&
        this._aggregationStrategy() !== "raw"
      ) {
        // Pure tail appends aggregate among themselves and splat additively
        // onto the existing field. Jobs start at _aggTailStart so work that
        // arrived during worker backpressure remains covered. Replacement
        // updates aggregate the whole store.
        const incremental =
          this._store.appendOnly &&
          !this._fullSplatNeeded &&
          this._aggTailStart > 0

        this._submitAggregation(
          incremental ? this._aggTailStart : 0,
          incremental,
        )
      } else {
        if (this._options.aggregation) this._syncRawAggregationCoverage()
        this._stageDirectStoreChange(dirtyMin, dirtyMax)
      }

      this._store.clearDirty()
    }

    this._applyPendingResult()
    this._scheduleAggregationRebase(now)
    this._render(renderer)
    this._submitUncoveredAggregation()
  }

  private _flushPersistentPoints(): void {
    const grid = this._persistentGrid

    if (!grid?.dirty) return

    const start = this._persistentFlushedPointCount
    const delta = grid.flushDelta()

    this._persistentFlushedPointCount = grid.pointCount
    this._store.adoptAggregateSnapshot(
      grid.data,
      grid.count,
      grid.totalWeight,
      grid.minWeight,
      grid.maxWeight,
      grid.geometricMeanWeight,
    )
    this._syncToneMapping()
    this._setRawRenderSnapshot()
    this._clearAutoMaxSamples()
    this._autoMaxSourceComplete = false
    this._syncAccumulationEncoding()
    this._updateAutoMaxThrottled()

    if (this._fullSplatNeeded) {
      this._intensity.write(grid.data, grid.count, 0, grid.count - 1)
      this._masterSplatBuffersStale = false
    } else if (delta.count > 0) {
      this._pendingSplats.push({
        data: delta.data,
        count: delta.count,
        append: true,
        strategy: "continuous",
        stats: {
          effectiveStrategy: "grid",
          path: "dense",
          inputCount: grid.pointCount - start,
          activeCount: grid.pointCount - start,
          gridNodeCount: delta.count,
          compressionRatio:
            grid.pointCount > start
              ? delta.count / (grid.pointCount - start)
              : 0,
          rawMix: 0,
          gridMix: 1,
        },
        calibration: null,
        preserveAutoMaxSamples: false,
        aggregationCellSize: grid.cellSize,
        start,
        end: grid.pointCount,
        release: null,
      })
      this._masterSplatBuffersStale = true
    }

    this._syncColorizeVisibility()
  }

  private _stageDirectStoreChange(dirtyMin: number, dirtyMax: number): void {
    this._setRawRenderSnapshot()
    this._syncAccumulationEncoding()
    const incrementalAppend = this._store.appendOnly && !this._fullSplatNeeded

    if (incrementalAppend) {
      this._masterSplatBuffersStale = true
    } else {
      this._intensity.write(
        this._store.data,
        this._store.count,
        dirtyMin,
        dirtyMax,
      )
      this._masterSplatBuffersStale = false
    }
    this._trackIncremental(dirtyMin, dirtyMax)
    this._updateAutoMaxThrottled()
  }

  private _syncRawAggregationCoverage(): void {
    this._aggTailStart = this._store.count
    this._aggregationDesiredEnd = this._store.count
    this._aggregationNeedsResubmit = false
    this._aggregationRebaseDueAt = 0
    this._aggregationAppendBatches = 0
    this._aggregationTailPoints = 0
    this._lastFullAggregationAt = performance.now()
    this._appendsSinceSync = false
    this._fullAggregationPending = false
  }

  private _render(renderer: Renderer): void {
    ensureWebgpuPipelineFormats(renderer)

    if (!this._rt) {
      this._initTargets(renderer)
    } else {
      this._syncDensityEngine(renderer)
    }

    const decay = this._options.decay > 0

    if (decay && this._fullSplatNeeded) {
      this._rebuildDecaySnapshot()
    }

    // Run a pending data/radius estimate before a full splat can end this
    // frame early. In the float format this updates the max uniform; in
    // r8unorm it keeps the replacement splat on the same frame.
    const now = performance.now()

    this._advanceAutoMaxTransition(now)
    if (this._autoMaxPending && now >= this._autoMaxDueAt) {
      this._updateAutoMax()
    }
    if (this._aggregationZoomPending && now >= this._aggregationZoomDueAt) {
      this._updateZoomAggregation()
    }
    if (this._autoMaxZoomPending && now >= this._autoMaxZoomDueAt) {
      this._updateZoomAutoMax()
    }

    // Full re-splat: draws the master chunk buffers and replaces the whole
    // field, so it renders alone with clear:true. Skipping decay here is
    // not a behavior change — the old code ran decay first and then
    // cleared its output with this very render.
    if (this._fullSplatNeeded) {
      if (
        this._options.aggregation &&
        (this._appendsSinceSync || this._fullAggregationPending) &&
        this._store.count > 0
      ) {
        // Zoom replacements re-splat the last complete master at the current
        // radius while the worker prepares the current aggregation grid.
        // Appended master buffers wait for a full aggregation result.
        if (this._appendsSinceSync) {
          const preserveAutoMaxSamples =
            this._preserveAutoMaxOnNextFullAggregation

          this._submitAggregation(0, false, preserveAutoMaxSamples)
        }
        if (this._resplatAggregationMasterWhilePending) {
          this._fullSplatNeeded = false
          this._incrementalMin = -1
          this._incrementalMax = -1
          this._renderFullField(renderer)
        }
      } else {
        if (this._masterSplatBuffersStale) {
          this._intensity.write(
            this._store.data,
            this._store.count,
            0,
            this._store.count - 1,
          )
          this._masterSplatBuffersStale = false
        }
        if (this._targetResizePending) this._resizeTargets()
        this._fullSplatNeeded = false
        this._incrementalMin = -1
        this._incrementalMax = -1
        this._renderFullField(renderer)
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
      this._intensity.upload(renderer)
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

  private _renderFullField(renderer: Renderer): void {
    this._intensity.upload(renderer)

    if (this._densityEngine === "gather") {
      const gathered = this._webgpuDensity.render({
        renderer,
        target: this._rt!,
        pointBuffer: this._intensity.getPointBuffer(this._store.count),
        pointCount: this._store.count,
        width: this._options.width,
        height: this._options.height,
        resolution: this._resolutionScale,
        radius: this._intensity.radius,
        weightScale: this._intensity.weightScale,
        format: this._format as "r16float" | "r32float",
      })

      if (gathered) {
        this._setFrameChildren(false, false)
        this._rtDirty = false
        this._fullSplatNeeded = false

        return
      }

      this._setDensityEngine("raster")
    }

    this._setFrameChildren(true, false)
    this._frameRenderOptions.target = this._rt!
    this._frameRenderOptions.clear = true
    renderer.render(this._frameRenderOptions)
    this._rtDirty = false
    this._fullSplatNeeded = false
  }

  /** Toggles the frame group's children; they are never re-parented. */
  private _setFrameChildren(fullSplat: boolean, staged: boolean): void {
    this._intensity.root.renderable = fullSplat
    this._intensity.stagingRoot.renderable = staged
  }

  private _aggregateDecayAppend(dirtyMin: number, dirtyMax: number): void {
    const count = dirtyMax - dirtyMin + 1
    const strategy = this._aggregationStrategy()
    const stats = this._createAggregationStats(strategy, count)

    this._ensureAggregationOutput(count, strategy)

    const outCount = this._aggregatePoints(
      this._store.data.subarray(dirtyMin * 3),
      count,
      this._aggOut,
      strategy,
      stats,
    )

    this._pendingSplats.push({
      data: this._aggOut,
      count: outCount,
      append: true,
      strategy,
      stats,
      calibration: null,
      preserveAutoMaxSamples: false,
      aggregationCellSize: this._options.aggregationCellSize,
      start: dirtyMin,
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
    this._sourceVersion++
    this._aggregationGeneration++
    this._releasePending()
    this._aggTailStart = this._store.count
    this._appendsSinceSync = false

    let data = this._store.data
    let count = this._store.count
    let effectiveStrategy: RenderSnapshotIdentity["effectiveStrategy"] = "raw"

    if (this._options.aggregation && count > 0) {
      const strategy = this._aggregationStrategy()
      const stats = this._createAggregationStats(strategy, count)

      this._ensureAggregationOutput(count)
      count = this._aggregatePoints(data, count, this._aggOut, strategy, stats)
      data = this._aggOut
      effectiveStrategy = stats.effectiveStrategy
    }

    this._setRenderSnapshot(
      {
        sourceVersion: this._sourceVersion,
        generation: this._aggregationGeneration,
        configKey: this._options.aggregation
          ? this._aggregationConfigKey()
          : "direct-decay",
        effectiveStrategy,
        coveredEnd: this._store.count,
      },
      true,
    )
    this._replaceRenderSnapshotWeightRange(data, count, null)
    this._syncAccumulationEncoding()
    if (this._options.aggregation && this._options.maxIntensity === "auto") {
      this._replaceAutoMaxSource(data, count)
    }
    this._intensity.write(data, count, 0, count - 1)
    this._masterSplatBuffersStale = false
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
    this._syncToneMapping()
    this._lastDecayCompactionFrame = this._decayFrame
    this._aggTailStart = this._store.count
    this._syncColorizeVisibility()
  }

  private _decayPruneThreshold(): number {
    const encodedThreshold =
      this._format === "r8unorm"
        ? UNORM8_HALF_STEP
        : this._format === "r16float"
          ? FLOAT16_MIN_SUBNORMAL
          : FLOAT32_MIN_SUBNORMAL

    return encodedThreshold / Math.max(this._intensity.weightScale, 1e-12)
  }

  private _ensureAggregationOutput(
    count: number,
    strategy: AggregationStrategy = this._aggregationStrategy(),
  ): void {
    const outputCount = strategy === "continuous" ? count * 2 : count

    if (this._aggOut.length < outputCount * 3) {
      this._aggOut = new Float32Array(outputCount * 3)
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

  private _submitAggregation(
    start: number,
    append: boolean,
    preserveAutoMaxSamples = false,
  ): void {
    this._aggregationDesiredEnd = Math.max(
      this._aggregationDesiredEnd,
      this._store.count,
    )
    if (!append && this._fullAggregationPending) {
      this._aggregationNeedsResubmit = true

      return
    }

    const { aggregationCellSize } = this._options
    const strategy = this._aggregationStrategy()
    const minimumRawMix = this._continuousMinimumRawMix()
    const configKey = this._aggregationConfigKey()
    const calibration =
      !append && this._options.maxIntensity === "auto"
        ? this._createAutoMaxCalibrationRequest(!preserveAutoMaxSamples)
        : null
    const jobStart = append ? start : 0
    const end = this._store.count
    const count = end - jobStart

    // Nothing new to aggregate (also guards a cursor left stale by paths
    // that bypassed _resetAggregationSync).
    if (count <= 0) {
      this._aggregationNeedsResubmit =
        this._aggTailStart < this._aggregationDesiredEnd

      return
    }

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
      const request = {
        data: this._store.data.subarray(jobStart * 3, end * 3),
        count,
        cellSize: aggregationCellSize,
        strategy,
        minimumRawMix,
        width: this._options.width,
        height: this._options.height,
        calibration,
        kind: append ? "append" as const : "full" as const,
        start: jobStart,
        end,
        generation: this._aggregationGeneration,
        sourceVersion: this._sourceVersion,
        configKey,
      }
      const submitted = this._aggregator.submit(
        request,
        (out, outCount, completed, stats, completedCalibration) => {
          if (completed.kind === "full") {
            this._fullAggregationPending = false
          }
          const completedAppend = completed.kind === "append"
          const renderableZoomIntermediate = this._isRenderableZoomIntermediate(
            completed,
            completedAppend,
            completed.end,
            completed.strategy,
          )

          if (
            !this._isCurrentAggregationIdentity(completed) &&
            !renderableZoomIntermediate
          ) {
            this._invalidateAggregationResult()
            this._aggregator?.release(out.buffer as ArrayBuffer)

            return
          }

          this._pendingResults.push({
            data: out,
            count: outCount,
            append: completedAppend,
            strategy: completed.strategy,
            stats,
            calibration: completedCalibration,
            preserveAutoMaxSamples,
            aggregationCellSize: completed.cellSize,
            start: completed.start,
            end: completed.end,
            generation: completed.generation,
            sourceVersion: completed.sourceVersion,
            configKey: completed.configKey,
            release: () => this._aggregator?.release(out.buffer as ArrayBuffer),
          })
        },
      )

      if (!submitted) {
        this._aggregationNeedsResubmit = true

        return
      }

      if (!append) this._fullAggregationPending = true
      this._aggregationNeedsResubmit = false

      return
    }

    this._aggregationNeedsResubmit = false
    this._ensureAggregationOutput(count, strategy)
    const stats = this._createAggregationStats(strategy, count)

    const outCount = this._aggregatePoints(
      this._store.data.subarray(jobStart * 3, end * 3),
      count,
      this._aggOut,
      strategy,
      stats,
      minimumRawMix,
    )

    const resultData = this._takeSyncResult(outCount)

    resultData.set(this._aggOut.subarray(0, outCount * 3))
    this._pendingResults.push({
      // Copy out of the shared scratch buffer: a second sync submit in the
      // same frame (e.g. a full re-aggregation behind an append) needs an
      // independent result until both are drained.
      data: resultData,
      count: outCount,
      append,
      strategy,
      stats,
      calibration: null,
      preserveAutoMaxSamples,
      aggregationCellSize,
      start: jobStart,
      end,
      generation: this._aggregationGeneration,
      sourceVersion: this._sourceVersion,
      configKey,
      release: () => this._releaseSyncResult(resultData),
    })
  }

  private _aggregationConfigKey(): string {
    const strategy = this._aggregationStrategy()

    if (strategy === "raw") {
      return `${this._aggregationGeneration}:raw`
    }
    if (strategy === "centroid") {
      return [
        this._aggregationGeneration,
        strategy,
        this._options.aggregationCellSize,
      ].join(":")
    }

    return [
      this._aggregationGeneration,
      strategy,
      this._options.aggregationCellSize,
      this._options.width,
      this._options.height,
    ].join(":")
  }

  private _isCurrentAggregationIdentity(
    identity: AggregationIdentity,
  ): boolean {
    return (
      this._isCurrentAggregationSource(identity) &&
      identity.configKey === this._aggregationConfigKey()
    )
  }

  private _isCurrentAggregationSource(identity: AggregationIdentity): boolean {
    return (
      identity.generation === this._aggregationGeneration &&
      identity.sourceVersion === this._sourceVersion
    )
  }

  private _isRenderableZoomIntermediate(
    identity: AggregationIdentity,
    append: boolean,
    end: number,
    strategy: AggregationStrategy,
  ): boolean {
    return (
      this._aggregationZoomPending &&
      this._aggregationCellSizeFollowsRadius &&
      !append &&
      strategy === "continuous" &&
      this._aggregationStrategy() === "continuous" &&
      end === this._store.count &&
      this._isCurrentAggregationSource(identity)
    )
  }

  private _invalidateAggregationResult(): void {
    if (this._aggregationZoomPending) {
      this._updateZoomAggregation()
    } else {
      this._aggTailStart = 0
      this._appendsSinceSync = this._store.count > 0
      this._fullSplatNeeded = true
    }
    this._aggregationNeedsResubmit = this._store.count > 0
  }

  private _submitUncoveredAggregation(): void {
    if (
      !this._options.aggregation ||
      this._options.decay > 0 ||
      !this._aggregationNeedsResubmit ||
      this._fullAggregationPending ||
      this._aggregationZoomPending ||
      this._store.count === 0
    ) {
      return
    }

    if (this._aggTailStart >= this._aggregationDesiredEnd) {
      this._aggregationNeedsResubmit = false

      return
    }

    const append = this._aggTailStart > 0 && !this._fullSplatNeeded

    this._submitAggregation(append ? this._aggTailStart : 0, append)
  }

  private _scheduleAggregationRebase(now: number): void {
    const tailPressure =
      this._aggregationTailPoints >= AGGREGATION_REBASE_MIN_TAIL_POINTS &&
      this._aggregationTailPoints >=
        this._store.count * AGGREGATION_REBASE_TAIL_RATIO
    const batchPressure =
      this._aggregationAppendBatches >= AGGREGATION_REBASE_BATCH_LIMIT
    const agePressure =
      this._lastFullAggregationAt > 0 &&
      now - this._lastFullAggregationAt >= AGGREGATION_REBASE_MAX_INTERVAL_MS
    const idle =
      this._aggregationRebaseDueAt > 0 && now >= this._aggregationRebaseDueAt

    if (
      this._aggregationRebaseDueAt === 0 ||
      (!idle && !tailPressure && !batchPressure && !agePressure) ||
      !this._appendsSinceSync ||
      this._aggregationStrategy() === "raw" ||
      this._fullAggregationPending ||
      this._aggregator?.busy ||
      this._aggTailStart < this._aggregationDesiredEnd
    ) {
      return
    }

    this._aggregationRebaseDueAt = 0
    this._aggTailStart = 0
    this._aggregationNeedsResubmit = true
    this._fullSplatNeeded = true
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

  private _aggregatePoints(
    data: Float32Array,
    count: number,
    out: Float32Array,
    strategy: AggregationStrategy = this._aggregationStrategy(),
    stats: AggregationStats = this._createAggregationStats(strategy, count),
    minimumRawMix: number = this._continuousMinimumRawMix(),
  ): number {
    if (strategy === "raw") {
      out.set(data.subarray(0, count * 3))

      return count
    }
    if (strategy === "continuous") {
      return aggregatePointsContinuous(
        data,
        count,
        this._options.aggregationCellSize,
        out,
        this._scratch,
        this._aggregationBounds,
        stats,
        minimumRawMix,
      )
    }
    const outCount = aggregatePoints(
      data,
      count,
      this._options.aggregationCellSize,
      out,
      this._scratch,
      this._aggregationBounds,
    )

    stats.compressionRatio = count > 0 ? outCount / count : 0

    return outCount
  }

  private _aggregationStrategy(): AggregationStrategy {
    if (!this._aggregationCellSizeFollowsRadius) return "centroid"

    return this._store.count <= RADIUS_FOLLOWING_RAW_POINT_LIMIT
      ? "raw"
      : "continuous"
  }

  private _continuousMinimumRawMix(): number {
    const progress = Math.min(
      1,
      Math.max(
        0,
        (this._store.count - RADIUS_FOLLOWING_RAW_POINT_LIMIT) /
          (RADIUS_FOLLOWING_CONTINUOUS_POINT_LIMIT -
            RADIUS_FOLLOWING_RAW_POINT_LIMIT),
      ),
    )
    const eased = progress * progress * (3 - 2 * progress)

    return 1 - eased
  }

  private _createAggregationStats(
    strategy: AggregationStrategy,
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
      const currentIdentity = this._isCurrentAggregationIdentity(result)
      const renderableZoomIntermediate = this._isRenderableZoomIntermediate(
        result,
        result.append,
        result.end,
        result.strategy,
      )

      if (!currentIdentity && !renderableZoomIntermediate) {
        result.release?.()
        this._invalidateAggregationResult()

        continue
      }

      this._aggTailStart = Math.max(this._aggTailStart, result.end)
      this._aggregationNeedsResubmit =
        this._aggTailStart < this._aggregationDesiredEnd
      if (renderableZoomIntermediate) {
        // The same-source full result is useful during a continuous zoom.
        // The pending zoom state remains the synchronization owner and
        // submits a result carrying the current configuration identity.
        this._aggregationNeedsResubmit = true
      }

      if (result.append) {
        // Incremental: splat additively onto the current field in _render
        // (which owns the renderer), then release the buffer there. The
        // master chunk buffers intentionally stay stale — marked so the
        // next full-splat trigger re-aggregates the whole store instead.
        this._pendingSplats.push(result)
        this._setCompositeRenderSnapshot(result)
        this._appendRenderSnapshotWeightRange(result.data, result.count)
        this._syncAccumulationEncoding()
        this._appendsSinceSync = true
        this._continuousResultIsRaw = false
        this._aggregationAppendBatches++
        this._aggregationTailPoints += Math.max(0, result.end - result.start)
        this._clearAutoMaxSamples()

        // With decay the field is transient: freeze the domain to avoid
        // pumping the colors of the whole field on every batch. Otherwise
        // re-estimate over the full store, throttled off the hot path.
        if (this._options.decay === 0) {
          if (this._options.maxIntensity === "auto") {
            this._appendAutoMaxSource(result.data, result.count)
          }
          this._updateAutoMaxThrottled()
        }

        continue
      }

      // A full re-aggregation covers every append that landed before it
      // (the worker is FIFO), so those queued append splats would be
      // double-counted — drop them.
      for (const splat of this._pendingSplats) splat.release?.()
      this._pendingSplats.length = 0

      this._replaceRenderSnapshotWeightRange(
        result.data,
        result.count,
        result.calibration,
      )
      this._syncAccumulationEncoding()
      this._intensity.write(
        result.data,
        result.count,
        0,
        Math.max(0, result.count - 1),
      )
      this._setResultRenderSnapshot(result, !renderableZoomIntermediate)
      this._masterSplatBuffersStale = false
      this._resplatAggregationMasterWhilePending = false
      this._appendsSinceSync = false
      this._continuousResultIsRaw =
        result.strategy === "continuous" &&
        result.stats.effectiveStrategy === "raw"
      this._aggregationAppendBatches = 0
      this._aggregationTailPoints = 0
      this._lastFullAggregationAt = performance.now()
      if (result.end >= this._aggregationDesiredEnd) {
        this._aggregationRebaseDueAt = 0
      }
      this._preserveAutoMaxOnNextFullAggregation = false
      // Normalize against what is actually splatted: aggregation
      // concentrates cell weights at centroids, so the aggregated peak sits
      // above the raw one. A reusable copy stays available as the complete
      // zoom-normalization source after this result returns to its pool.
      if (this._options.maxIntensity === "auto") {
        this._replaceAutoMaxSource(
          result.data,
          result.count,
          this._autoMaxSnapshotKey,
          !renderableZoomIntermediate,
        )
        if (renderableZoomIntermediate) {
          if (this._autoMaxAnchorSnapshotKey) {
            this._rescaleAutoMaxForRadius()
          } else if (
            !this._applyTransientAutoMaxCalibration(result.calibration)
          ) {
            this._updateTransientAutoMax(result.data, result.count)
          }
        } else {
          if (
            !this._applyAutoMaxCalibration(
              result.calibration,
              result.preserveAutoMaxSamples,
            )
          ) {
            if (result.preserveAutoMaxSamples) {
              this._updateZoomAutoMax()
            } else {
              this._updateAutoMax(result.data, result.count)
            }
          }
        }
      } else {
        this._clearAutoMaxSource()
      }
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

  private _setRawRenderSnapshot(): void {
    this._renderSnapshotTotalWeight = this._store.totalWeight
    this._renderSnapshotMinWeight = this._store.minWeight
    this._setRenderSnapshot(
      {
        sourceVersion: this._sourceVersion,
        generation: this._aggregationGeneration,
        configKey: this._options.aggregation
          ? this._aggregationConfigKey()
          : "direct",
        effectiveStrategy: "raw",
        coveredEnd: this.pointCount,
      },
      true,
    )
  }

  private _setResultRenderSnapshot(
    result: PendingResult,
    final: boolean,
  ): void {
    this._setRenderSnapshot(
      {
        sourceVersion: result.sourceVersion,
        generation: result.generation,
        configKey: result.configKey,
        effectiveStrategy: result.stats.effectiveStrategy,
        coveredEnd: result.end,
      },
      final,
    )
  }

  private _setCompositeRenderSnapshot(result: PendingResult): void {
    this._setRenderSnapshot(
      {
        sourceVersion: result.sourceVersion,
        generation: result.generation,
        configKey: result.configKey,
        effectiveStrategy: "composite",
        coveredEnd: result.end,
      },
      true,
    )
  }

  private _setRenderSnapshot(
    identity: RenderSnapshotIdentity,
    final: boolean,
  ): void {
    this._renderSnapshotIdentity = { ...identity }
    this._renderSnapshotFinal = final
    this._refreshAutoMaxSnapshotKey()
  }

  private _refreshAutoMaxSnapshotKey(): boolean {
    const previousKey = this._autoMaxSnapshotKey
    const previousTrajectoryKey = this._autoMaxTrajectoryKey
    const identity = this._renderSnapshotIdentity

    this._autoMaxSnapshotKey = identity
      ? [
          identity.sourceVersion,
          identity.generation,
          identity.configKey,
          identity.effectiveStrategy,
          identity.coveredEnd,
          this._options.width,
          this._options.height,
          this._resolutionScale,
          this._format,
          this._densityEngine,
        ].join(":")
      : ""
    this._autoMaxTrajectoryKey = identity
      ? [
          "trajectory",
          identity.sourceVersion,
          identity.generation,
          identity.coveredEnd,
          this._options.width,
          this._options.height,
          this._resolutionScale,
          this._format,
          this._densityEngine,
        ].join(":")
      : ""

    if (
      previousTrajectoryKey &&
      previousTrajectoryKey !== this._autoMaxTrajectoryKey
    ) {
      this._removeAutoMaxSamples(previousTrajectoryKey)
    }

    if (previousKey && this._autoMaxSourceSnapshotKey === previousKey) {
      this._autoMaxSourceSnapshotKey = this._autoMaxSnapshotKey
    }

    return previousKey !== this._autoMaxSnapshotKey
  }

  private _clearRenderSnapshot(): void {
    this._renderSnapshotIdentity = null
    this._renderSnapshotFinal = true
    this._renderSnapshotTotalWeight = 0
    this._renderSnapshotMinWeight = 0
    this._autoMaxSnapshotKey = ""
    this._autoMaxAnchorSnapshotKey = ""
    this._removeAutoMaxSamples(this._autoMaxTrajectoryKey)
    this._autoMaxTrajectoryKey = ""
  }

  private _replaceRenderSnapshotWeightRange(
    data: Float32Array,
    count: number,
    calibration: AutoMaxCalibrationResult | null,
  ): void {
    if (calibration) {
      this._renderSnapshotTotalWeight = calibration.ceiling
      this._renderSnapshotMinWeight = calibration.minWeight

      return
    }

    const range = this._measureWeightRange(data, count)

    this._renderSnapshotTotalWeight = range.total
    this._renderSnapshotMinWeight = range.min
  }

  private _appendRenderSnapshotWeightRange(
    data: Float32Array,
    count: number,
  ): void {
    const range = this._measureWeightRange(data, count)

    this._renderSnapshotTotalWeight += range.total
    this._renderSnapshotMinWeight =
      this._renderSnapshotMinWeight > 0 && range.min > 0
        ? Math.min(this._renderSnapshotMinWeight, range.min)
        : Math.max(this._renderSnapshotMinWeight, range.min)
  }

  private _measureWeightRange(data: Float32Array, count: number): {
    total: number
    min: number
  } {
    let total = 0
    let min = Number.POSITIVE_INFINITY

    for (let offset = 2; offset < count * 3; offset += 3) {
      const weight = data[offset]!

      if (weight <= 0) continue
      total += weight
      min = Math.min(min, weight)
    }

    return {
      total,
      min: Number.isFinite(min) ? min : 0,
    }
  }

  private _replaceAutoMaxSource(
    data: Float32Array,
    count: number,
    snapshotKey = this._autoMaxSnapshotKey,
    final = this._renderSnapshotFinal,
  ): void {
    const required = count * 3

    if (
      this._autoMaxSource.length < required ||
      this._autoMaxSource.length >
        Math.max(required * 4, SYNC_RESULT_MIN_POINTS * 3)
    ) {
      let capacity = SYNC_RESULT_MIN_POINTS

      while (capacity < count) capacity *= 2
      this._autoMaxSource = new Float32Array(capacity * 3)
    }

    this._autoMaxSource.set(data.subarray(0, required), 0)
    this._autoMaxSourceCount = count
    this._autoMaxSourceComplete = true
    this._autoMaxSourceSnapshotKey = snapshotKey
    this._autoMaxSourceFinal = final
  }

  private _appendAutoMaxSource(
    data: Float32Array,
    count: number,
    snapshotKey = this._autoMaxSnapshotKey,
  ): void {
    const previousCount = this._autoMaxSourceCount
    const totalCount = previousCount + count
    const required = totalCount * 3

    if (this._autoMaxSource.length < required) {
      let capacity = SYNC_RESULT_MIN_POINTS

      while (capacity < totalCount) capacity *= 2
      const source = new Float32Array(capacity * 3)

      source.set(this._autoMaxSource.subarray(0, previousCount * 3), 0)
      this._autoMaxSource = source
    }

    this._autoMaxSource.set(data.subarray(0, count * 3), previousCount * 3)
    this._autoMaxSourceCount = totalCount
    this._autoMaxSourceComplete = true
    this._autoMaxSourceSnapshotKey = snapshotKey
    this._autoMaxSourceFinal = true
  }

  private _clearAutoMaxSource(releaseCapacity = false): void {
    if (releaseCapacity) this._autoMaxSource = new Float32Array(0)
    this._autoMaxSourceCount = 0
    this._autoMaxSourceComplete = false
    this._autoMaxSourceSnapshotKey = ""
    this._autoMaxSourceFinal = true
  }

  private _getAutoMaxSource(): AutoMaxSource | null {
    if (
      !this._options.aggregation ||
      this._aggregationStrategy() === "raw" ||
      this._continuousResultIsRaw
    ) {
      return {
        data: this._store.data,
        count: this._store.count,
        snapshotKey: this._autoMaxSnapshotKey,
        final: this._renderSnapshotFinal,
      }
    }

    if (this._autoMaxSourceComplete) {
      return {
        data: this._autoMaxSource,
        count: this._autoMaxSourceCount,
        snapshotKey: this._autoMaxSourceSnapshotKey,
        final: this._autoMaxSourceFinal,
      }
    }

    return null
  }

  private _deferAutoMaxUntil(dueAt: number): void {
    if (this._options.maxIntensity !== "auto") return

    this._autoMaxPending = true
    this._autoMaxDueAt = Math.max(this._autoMaxDueAt, dueAt)
  }

  private _deferZoomAggregation(now: number): void {
    // The first zoom frame submits immediately. Continued input coalesces at
    // frame cadence, and an in-flight result remains a useful intermediate
    // LOD while the latest cell size waits behind it.
    const dueAt = Math.max(
      now,
      this._lastZoomAggregationAt + ZOOM_AGGREGATION_INTERVAL_MS,
    )

    if (this._aggregationZoomPending) {
      this._aggregationZoomDueAt = Math.min(this._aggregationZoomDueAt, dueAt)

      return
    }

    this._aggregationZoomPending = true
    this._aggregationZoomDueAt = dueAt
  }

  private _updateZoomAggregation(): void {
    if (!this._options.aggregation || this._store.count === 0) {
      this._aggregationZoomPending = false
      this._aggregationZoomDueAt = 0

      return
    }
    if (this._fullAggregationPending) return

    this._resplatAggregationMasterWhilePending =
      this._resplatAggregationMasterWhilePending ||
      (this._aggTailStart >= this._store.count && !this._appendsSinceSync)
    this._aggregationZoomPending = false
    this._aggregationZoomDueAt = 0
    this._lastZoomAggregationAt = performance.now()
    this._aggTailStart = 0
    this._appendsSinceSync = true
    this._preserveAutoMaxOnNextFullAggregation = true
    this._fullSplatNeeded = true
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

  private _configuredAutoMaxRadiusRange(): {
    min: number
    max: number
  } | null {
    const { minZoom, maxZoom, radius } = this._options

    if (minZoom === undefined || maxZoom === undefined) return null

    const radiusAtMinZoom = radius / minZoom
    const radiusAtMaxZoom = radius / maxZoom

    return {
      min: Math.min(radiusAtMinZoom, radiusAtMaxZoom),
      max: Math.max(radiusAtMinZoom, radiusAtMaxZoom),
    }
  }

  private _autoMaxCalibrationRadii(anchorRadius: number): number[] {
    const range = this._configuredAutoMaxRadiusRange()

    if (!range) {
      return [
        anchorRadius,
        ...AUTO_MAX_CALIBRATION_RADIUS_RATIOS.map(
          (ratio) => anchorRadius * ratio,
        ),
      ]
    }

    const span = range.max / range.min
    const segmentCount =
      span <= 1
        ? 0
        : Math.min(
            AUTO_MAX_BOUNDED_CALIBRATION_SAMPLE_LIMIT - 2,
            Math.max(1, Math.ceil(Math.log2(span))),
          )
    const radii =
      segmentCount === 0
        ? [range.min]
        : Array.from(
            { length: segmentCount + 1 },
            (_, index) =>
              range.min * span ** (index / Math.max(1, segmentCount)),
          )

    radii.push(anchorRadius)
    radii.sort((a, b) => a - b)

    return radii.filter(
      (radius, index) =>
        index === 0 ||
        Math.abs(radius - radii[index - 1]!) /
          Math.max(radius, radii[index - 1]!) >
          1e-6,
    )
  }

  private _configuredAutoMaxTrajectoryCovers(
    radius: number,
    snapshotKey: string,
  ): boolean {
    const range = this._configuredAutoMaxRadiusRange()

    if (!range || radius < range.min || radius > range.max) return false

    let hasLowerSample = false
    let hasUpperSample = false

    for (const sample of this._autoMaxSamples) {
      if (sample.snapshotKey !== snapshotKey) continue
      if (sample.radius <= radius) hasLowerSample = true
      if (sample.radius >= radius) hasUpperSample = true
    }

    return hasLowerSample && hasUpperSample
  }

  private _createAutoMaxCalibrationRequest(
    includeRadiusPredictions = true,
  ): AutoMaxCalibrationRequest {
    const radius = this._intensity.radius

    return {
      radii: includeRadiusPredictions
        ? this._autoMaxCalibrationRadii(radius)
        : [radius],
      format: this._format,
      resolutionScale: this._resolutionScale,
      width: this._options.width,
      height: this._options.height,
    }
  }

  private _applyAutoMaxCalibration(
    calibration: AutoMaxCalibrationResult | null,
    transition = false,
  ): boolean {
    if (!calibration || !this._matchesAutoMaxRenderConfiguration(calibration)) {
      return false
    }

    const anchor = this._findCalibrationSample(
      calibration,
      this._intensity.radius,
    )

    if (!anchor) return false

    this._lastAutoMaxEstimate = performance.now()
    this._autoMaxPending = false
    this._autoMaxDueAt = 0
    this._autoMaxCeiling = Math.max(calibration.floor, calibration.ceiling)
    this._setAutoMaxAnchor(
      anchor.value,
      calibration.floor,
      this._autoMaxSnapshotKey,
      transition,
    )
    for (const sample of calibration.samples) {
      this._cacheAutoMaxSample(
        sample.radius,
        Math.max(calibration.floor, sample.value),
        this._autoMaxSnapshotKey,
      )
      this._cacheAutoMaxSample(
        sample.radius,
        Math.max(calibration.floor, sample.value),
        this._autoMaxTrajectoryKey,
      )
    }

    return true
  }

  private _applyTransientAutoMaxCalibration(
    calibration: AutoMaxCalibrationResult | null,
  ): boolean {
    if (!calibration || !this._matchesAutoMaxRenderConfiguration(calibration)) {
      return false
    }

    const sample = this._findCalibrationSample(
      calibration,
      this._intensity.radius,
    )

    if (!sample) return false

    this._lastAutoMaxEstimate = performance.now()
    this._autoMaxPending = false
    this._autoMaxDueAt = 0
    this._transitionMaxIntensity(
      Math.max(calibration.floor, sample.value, 1e-6),
    )

    return true
  }

  private _matchesAutoMaxRenderConfiguration(
    calibration: AutoMaxCalibrationResult,
  ): boolean {
    return (
      calibration.format === this._format &&
      calibration.resolutionScale === this._resolutionScale &&
      calibration.width === this._options.width &&
      calibration.height === this._options.height
    )
  }

  private _findCalibrationSample(
    calibration: AutoMaxCalibrationResult,
    radius: number,
  ): AutoMaxCalibrationSample | null {
    for (const sample of calibration.samples) {
      const relativeDifference =
        Math.abs(sample.radius - radius) / Math.max(sample.radius, radius)

      if (relativeDifference <= 0.001) return sample
    }

    return null
  }

  private _updateAutoMax(data?: Float32Array, count?: number): void {
    if (this._options.maxIntensity !== "auto") return

    const source: AutoMaxSource | null =
      data && count !== undefined
        ? {
            data,
            count,
            snapshotKey: this._autoMaxSnapshotKey,
            final: this._renderSnapshotFinal,
          }
        : this._getAutoMaxSource()

    if (!source) {
      this._autoMaxPending = false
      this._autoMaxDueAt = 0

      return
    }
    if (!source.final) {
      this._updateTransientAutoMax(source.data, source.count)

      return
    }

    this._lastAutoMaxEstimate = performance.now()
    this._autoMaxPending = false
    this._autoMaxDueAt = 0
    const floor = this._updateAutoMaxBounds(source.data, source.count)
    const estimate = this._estimateMaxIntensity(
      source.data,
      source.count,
      this._intensity.radius,
    )

    this._setAutoMaxAnchor(estimate, floor, source.snapshotKey)
    this._cacheAutoMaxCalibration(source.data, source.count, source.snapshotKey)
  }

  private _updateTransientAutoMax(data: Float32Array, count: number): void {
    this._lastAutoMaxEstimate = performance.now()
    this._autoMaxPending = false
    this._autoMaxDueAt = 0
    let floor = 0

    for (let offset = 2; offset < count * 3; offset += 3) {
      floor = Math.max(floor, data[offset]!)
    }

    const estimate = this._estimateMaxIntensity(
      data,
      count,
      this._intensity.radius,
    )

    this._transitionMaxIntensity(Math.max(floor, estimate, 1e-6))
  }

  private _updateZoomAutoMax(): void {
    if (this._options.maxIntensity !== "auto") return

    const source = this._getAutoMaxSource()

    if (!source) return
    if (!source.final) {
      this._autoMaxZoomPending = true
      this._autoMaxZoomDueAt = performance.now() + AUTO_MAX_SETTLE_MS

      return
    }

    this._autoMaxZoomPending = false
    this._autoMaxZoomDueAt = 0

    this._lastAutoMaxEstimate = performance.now()
    const floor = this._updateAutoMaxBounds(source.data, source.count)
    const estimate = this._estimateMaxIntensity(
      source.data,
      source.count,
      this._intensity.radius,
    )
    const value = Math.max(floor, estimate)

    this._autoMaxFloor = Math.max(1e-6, floor)
    this._cacheAutoMaxSample(this._intensity.radius, value, source.snapshotKey)
    this._cacheAutoMaxSample(
      this._intensity.radius,
      value,
      this._autoMaxTrajectoryKey,
    )
    this._transitionMaxIntensity(value)
  }

  private _updateAutoMaxBounds(data: Float32Array, count: number): number {
    let floor = 0
    let ceiling = 0

    for (let offset = 2; offset < count * 3; offset += 3) {
      const value = data[offset]!

      if (value > floor) floor = value
      if (value > 0) ceiling += value
    }

    this._autoMaxCeiling = Math.max(floor, ceiling)

    return floor
  }

  private _setAutoMaxAnchor(
    value: number,
    floor: number = 1,
    snapshotKey = this._autoMaxSnapshotKey,
    transition = false,
  ): void {
    this._removeAutoMaxSamples(snapshotKey)
    this._autoMaxZoomPending = false
    this._autoMaxZoomDueAt = 0
    this._cancelAutoMaxTransition()
    this._autoMaxAnchorRadius = this._intensity.radius
    this._autoMaxAnchorSnapshotKey = snapshotKey
    this._autoMaxFloor = Math.max(1e-6, floor)
    this._autoMaxAnchorValue = Math.max(this._autoMaxFloor, value)
    this._cacheAutoMaxSample(
      this._autoMaxAnchorRadius,
      this._autoMaxAnchorValue,
      snapshotKey,
    )
    this._cacheAutoMaxSample(
      this._autoMaxAnchorRadius,
      this._autoMaxAnchorValue,
      this._autoMaxTrajectoryKey,
    )
    if (transition) {
      this._transitionMaxIntensity(this._autoMaxAnchorValue)
    } else {
      this._applyMaxIntensity(this._autoMaxAnchorValue)
    }
  }

  private _findAutoMaxSample(
    radius: number,
    snapshotKey = this._autoMaxSnapshotKey,
  ): AutoMaxSample | null {
    for (let index = this._autoMaxSamples.length - 1; index >= 0; index--) {
      const sample = this._autoMaxSamples[index]!

      if (sample.snapshotKey !== snapshotKey) continue
      const relativeDifference =
        Math.abs(sample.radius - radius) / Math.max(sample.radius, radius)

      if (relativeDifference <= 0.001) return sample
    }

    return null
  }

  private _predictAutoMax(
    radius: number,
    snapshotKey = this._autoMaxSnapshotKey,
  ): number {
    let lower: AutoMaxSample | null = null
    let lowerNeighbor: AutoMaxSample | null = null
    let upper: AutoMaxSample | null = null
    let upperNeighbor: AutoMaxSample | null = null

    for (const sample of this._autoMaxSamples) {
      if (sample.snapshotKey !== snapshotKey) continue
      if (sample.radius < radius) {
        if (!lower || sample.radius > lower.radius) {
          lowerNeighbor = lower
          lower = sample
        } else if (!lowerNeighbor || sample.radius > lowerNeighbor.radius) {
          lowerNeighbor = sample
        }
      } else if (sample.radius > radius) {
        if (!upper || sample.radius < upper.radius) {
          upperNeighbor = upper
          upper = sample
        } else if (!upperNeighbor || sample.radius < upperNeighbor.radius) {
          upperNeighbor = sample
        }
      }
    }

    let start: AutoMaxSample | null
    let end: AutoMaxSample | null

    if (lower && upper) {
      start = lower
      end = upper
    } else if (lower) {
      start = lowerNeighbor
      end = lower
    } else {
      start = upper
      end = upperNeighbor
    }

    if (!start || !end || end.radius <= start.radius) {
      return Math.min(
        this._autoMaxCeiling,
        Math.max(
          this._autoMaxFloor,
          (this._autoMaxAnchorValue * radius * radius) /
            (this._autoMaxAnchorRadius * this._autoMaxAnchorRadius),
        ),
      )
    }

    const exponent = Math.min(
      2,
      Math.max(
        0,
        Math.log(end.value / start.value) / Math.log(end.radius / start.radius),
      ),
    )

    return Math.min(
      this._autoMaxCeiling,
      Math.max(
        this._autoMaxFloor,
        start.value * (radius / start.radius) ** exponent,
      ),
    )
  }

  private _cacheAutoMaxSample(
    radius: number,
    value: number,
    snapshotKey = this._autoMaxSnapshotKey,
  ): void {
    if (!snapshotKey) return
    const sample = this._findAutoMaxSample(radius, snapshotKey)

    if (sample) {
      sample.radius = radius
      sample.value = Math.max(this._autoMaxFloor, value)

      return
    }

    this._autoMaxSamples.push({
      snapshotKey,
      radius,
      value: Math.max(this._autoMaxFloor, value),
    })
    if (this._autoMaxSamples.length > AUTO_MAX_SAMPLE_LIMIT) {
      this._autoMaxSamples.shift()
    }
  }

  private _cacheAutoMaxCalibration(
    data: Float32Array,
    count: number,
    snapshotKey = this._autoMaxSnapshotKey,
  ): void {
    for (const radius of this._autoMaxCalibrationRadii(
      this._autoMaxAnchorRadius,
    )) {
      const cached = this._findAutoMaxSample(radius, snapshotKey)
      const value =
        cached?.value ??
        Math.max(
          this._autoMaxFloor,
          this._estimateMaxIntensity(data, count, radius),
        )

      this._cacheAutoMaxSample(radius, value, snapshotKey)
      this._cacheAutoMaxSample(radius, value, this._autoMaxTrajectoryKey)
    }
  }

  private _removeAutoMaxSamples(snapshotKey: string): void {
    if (!snapshotKey) return

    for (let index = this._autoMaxSamples.length - 1; index >= 0; index--) {
      if (this._autoMaxSamples[index]!.snapshotKey === snapshotKey) {
        this._autoMaxSamples.splice(index, 1)
      }
    }
  }

  private _estimateMaxIntensity(
    data: Float32Array,
    count: number,
    radius: number,
  ): number {
    return estimateRenderedMaxIntensity(
      data,
      count,
      radius,
      this._scratch,
      this._aggregationBounds,
      this._densityEngine === "gather" ? "r32float" : this._format,
      this._resolutionScale,
    )
  }

  private _clearAutoMaxSamples(preserveCeiling = false): void {
    this._autoMaxSamples.length = 0
    this._autoMaxAnchorSnapshotKey = ""
    this._autoMaxZoomPending = false
    this._autoMaxZoomDueAt = 0
    if (!preserveCeiling) {
      this._autoMaxCeiling = Number.POSITIVE_INFINITY
    }
    this._cancelAutoMaxTransition()
  }

  private _transitionMaxIntensity(value: number): void {
    const target = Math.max(1e-6, value)
    const relativeDifference =
      Math.abs(this._maxIntensity - target) /
      Math.max(this._maxIntensity, target)

    if (
      this._format === "r8unorm" ||
      relativeDifference <= AUTO_MAX_TRANSITION_EPSILON
    ) {
      this._applyMaxIntensity(target)

      return
    }

    const now = performance.now()

    this._autoMaxTransitionStartValue = this._maxIntensity
    this._autoMaxTransitionTargetValue = target
    this._autoMaxTransitionStartAt = now
    this._autoMaxTransitionEndAt = now + AUTO_MAX_TRANSITION_MS
  }

  private _advanceAutoMaxTransition(now: number): void {
    if (this._autoMaxTransitionEndAt === 0) return

    if (now >= this._autoMaxTransitionEndAt) {
      const target = this._autoMaxTransitionTargetValue

      this._cancelAutoMaxTransition()
      this._writeMaxIntensity(target)

      return
    }

    const progress =
      (now - this._autoMaxTransitionStartAt) /
      (this._autoMaxTransitionEndAt - this._autoMaxTransitionStartAt)
    const eased = progress * progress * (3 - 2 * progress)
    const startLog = Math.log(this._autoMaxTransitionStartValue)
    const targetLog = Math.log(this._autoMaxTransitionTargetValue)

    this._writeMaxIntensity(Math.exp(startLog + (targetLog - startLog) * eased))
  }

  private _cancelAutoMaxTransition(): void {
    this._autoMaxTransitionStartValue = 0
    this._autoMaxTransitionTargetValue = 0
    this._autoMaxTransitionStartAt = 0
    this._autoMaxTransitionEndAt = 0
  }

  private _applyMaxIntensity(value: number): void {
    this._cancelAutoMaxTransition()
    this._writeMaxIntensity(value)
  }

  private _writeMaxIntensity(value: number): void {
    this._maxIntensity = Math.max(1e-6, value)
    this._syncToneMapping()

    const weightScale = accumulationWeightScale(
      this._format,
      this._renderSnapshotTotalWeight,
      this._renderSnapshotMinWeight,
      this._maxIntensity,
    )
    const scaleChanged = weightScale !== this._intensity.weightScale

    this._intensity.weightScale = weightScale
    this._colorize.max =
      this._format === "r8unorm"
        ? Math.min(1, this._maxIntensity * weightScale)
        : this._maxIntensity * weightScale
    if (scaleChanged) this._fullSplatNeeded = true
  }

  private _syncAccumulationEncoding(): void {
    this._writeMaxIntensity(this._maxIntensity)
  }

  private _syncRadius(): boolean {
    const previousCellSize = this._options.aggregationCellSize

    this._intensity.radius = this._options.radius / this._zoom
    if (this._aggregationCellSizeFollowsRadius) {
      this._options.aggregationCellSize = Math.max(
        1e-6,
        this._intensity.radius / 4,
      )
    }

    return this._options.aggregationCellSize !== previousCellSize
  }

  private _rebuildLut(): void {
    buildLutData(
      this._options.gradient,
      this._options.minOpacity,
      this._lutData,
    )
    ;(this._colorize.resources.uLut as TextureSource).update()
  }

  private _selectDensityEngine(renderer: Renderer): HeatmapDensityEngine {
    return this._webgpuDensity.select({
      renderer,
      requested: this._options.webgpuDensity,
      format: this._format,
      aggregation: this._options.aggregation,
      decay: this._options.decay,
      pointCount: this._store.count,
      pointChunkSize: this._intensity.chunkSize,
      width: this._options.width,
      height: this._options.height,
      resolution: this._resolutionScale,
      radius: this._intensity.radius,
      costRadius: this._options.radius,
    })
  }

  private _setDensityEngine(engine: HeatmapDensityEngine): void {
    if (engine === this._densityEngine) return

    this._densityEngine = engine
    const snapshotChanged = this._refreshAutoMaxSnapshotKey()

    if (snapshotChanged && this._options.maxIntensity === "auto") {
      this._updateAutoMax()
    }
  }

  private _syncDensityEngine(renderer: Renderer): void {
    const engine = this._selectDensityEngine(renderer)

    if (engine === this._densityEngine) return

    this._setDensityEngine(engine)
    this._fullSplatNeeded = true
  }

  private _initTargets(renderer: Renderer): void {
    const previousFormat = this._format

    this._format = detectAccumulationFormat(
      renderer,
      this._options.accumulationPrecision,
    )
    this._densityEngine = this._selectDensityEngine(renderer)
    this._rt = this._createTarget()
    this._targetResizePending = false
    this._rtDirty = true
    this._colorize.setIntensity(this._rt)
    this._colorize.resize(this._options.width, this._options.height)
    this._syncColorizeVisibility()
    this._intensity.root.scale.set(this._resolutionScale)
    this._intensity.stagingRoot.scale.set(this._resolutionScale)

    const snapshotChanged = this._refreshAutoMaxSnapshotKey()

    this._applyMaxIntensity(this._maxIntensity)
    if (
      this._options.maxIntensity === "auto" &&
      (snapshotChanged || previousFormat !== this._format)
    ) {
      this._updateAutoMax()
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
    this._targetResizePending = false
    this._rtBack = null
    this._rtDirty = true
    this._colorize.setIntensity(this._rt)
    this._colorize.resize(this._options.width, this._options.height)
    this._syncColorizeVisibility()
    this._intensity.root.scale.set(this._resolutionScale)
    this._intensity.stagingRoot.scale.set(this._resolutionScale)

    if (
      this._refreshAutoMaxSnapshotKey() &&
      this._options.maxIntensity === "auto"
    ) {
      this._updateAutoMax()
    }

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
