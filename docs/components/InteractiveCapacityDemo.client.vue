<script setup lang="ts">
import type { HeatmapLayerLike } from '~/utils/heatmap-contract'
import {
  CAPACITY_BATCH_SIZE,
  CAPACITY_RADIUS,
  CAPACITY_TARGETS,
  CAPACITY_WORLD_HEIGHT,
  CAPACITY_WORLD_WIDTH,
  fillCapacityPoints,
  formatCapacityBytes,
  formatCapacityCount,
  measureNativeFrameMs,
  summarizeFrames,
} from '~/utils/interactive-capacity'
import {
  createManualCamera,
  type InteractionCamera,
} from '~/utils/manual-camera'
import { bindTickerVisibility } from '~/utils/ticker-visibility'
import {
  createHighPrecisionGpu,
  type ExternalGpu,
} from '~/utils/webgpu-device'

type Backend = 'webgl' | 'webgpu'
type BenchmarkMode = 'static' | 'dynamic'
type CameraMode = 'auto' | 'manual'
type BenchmarkStatus =
  | 'preparing'
  | 'warming'
  | 'measuring'
  | 'smooth'
  | 'limited'

const FRAME_WINDOW = 240
const WARMUP_FRAMES = 30
const METRIC_UPDATE_INTERVAL = 15
const RAW_BYTES_PER_POINT = 3 * Float32Array.BYTES_PER_ELEMENT

const host = ref<HTMLElement | null>(null)
const canvasHost = ref<HTMLElement | null>(null)
const backend = ref<Backend>('webgl')
const activeBackend = ref<Backend>('webgl')
const benchmarkMode = ref<BenchmarkMode>('static')
const cameraMode = ref<CameraMode>('auto')
const benchmarkTarget = ref<number>(1_000_000)
const error = ref('')
const backendNotice = ref('')
const rebuilding = ref(true)
const stats = reactive({
  sourcePoints: 0,
  gpuSplats: 0,
  preparedPoints: 0,
  rawBytes: 0,
  nativeHz: 0,
  fps: 0,
  frameP95: 0,
  frameP99: 0,
  droppedFrameRatio: 0,
  updateMs: 0,
  ingestionMs: 0,
  generationMs: 0,
  preparationMs: 0,
  samples: 0,
  status: 'preparing' as BenchmarkStatus,
})

let cleanup: (() => void) | undefined
let rebuildTimer: ReturnType<typeof setTimeout> | undefined
let resetBenchmark: (() => void) | undefined
let pendingBackendNotice = ''

const preparationProgress = computed(() =>
  Math.min(100, (stats.preparedPoints / benchmarkTarget.value) * 100),
)
const rawTargetBytes = computed(
  () => benchmarkTarget.value * RAW_BYTES_PER_POINT,
)
const benchmarkStatusLabel = computed(() => {
  if (stats.status === 'preparing') return 'Preparing'
  if (stats.status === 'warming') return 'Warming'
  if (stats.status === 'measuring') return 'Measuring'
  if (stats.status === 'smooth') return 'Native smooth'

  return 'Over budget'
})
const benchmarkStatusClass = computed(() => {
  if (stats.status === 'smooth') {
    return 'bg-emerald-950/85 text-emerald-300'
  }
  if (stats.status === 'limited') {
    return 'bg-rose-950/85 text-rose-300'
  }

  return 'bg-slate-950/85 text-slate-300'
})

function selectBenchmarkMode(mode: BenchmarkMode) {
  if (benchmarkMode.value === mode) return
  benchmarkMode.value = mode
  resetBenchmark?.()
}

function selectBenchmarkTarget(target: number) {
  if (benchmarkTarget.value === target) return
  benchmarkTarget.value = target
  resetBenchmark?.()
}

function scheduleRebuild() {
  clearTimeout(rebuildTimer)
  rebuildTimer = setTimeout(() => void rebuild(), 150)
}

function nextFrame(): Promise<number> {
  return new Promise((resolve) => requestAnimationFrame(resolve))
}

function fixedMaxIntensity(pointCount: number): number {
  return Math.max(96, pointCount / 250)
}

async function rebuild() {
  cleanup?.()
  cleanup = undefined
  error.value = ''
  backendNotice.value = pendingBackendNotice
  pendingBackendNotice = ''
  rebuilding.value = true

  const el = canvasHost.value
  const visualHost = host.value
  const requestedBackend = backend.value
  let ownedGpu: ExternalGpu | undefined

  if (!el || !visualHost) return
  el.innerHTML = ''

  try {
    const { pixi, HeatmapLayer } = await loadPixiHeatmap()
    const applicationOptions = {
      resizeTo: el,
      background: '#05070d',
      antialias: false,
      autoDensity: true,
      resolution: Math.min(window.devicePixelRatio || 1, 2),
    }
    let app = new pixi.Application()

    if (requestedBackend === 'webgpu') {
      try {
        ownedGpu = await createHighPrecisionGpu()
        await app.init({
          ...applicationOptions,
          preference: ['webgpu'],
          webgpu: { gpu: ownedGpu },
        })
      } catch (webgpuError) {
        ownedGpu?.device.destroy()
        ownedGpu = undefined
        backendNotice.value = `WebGPU initialization failed: ${
          webgpuError instanceof Error
            ? webgpuError.message
            : String(webgpuError)
        }. WebGL fallback is active.`
        app = new pixi.Application()
        await app.init({
          ...applicationOptions,
          preference: ['webgl'],
        })
      }
    } else {
      await app.init({
        ...applicationOptions,
        preference: ['webgl'],
      })
    }

    app.ticker.stop()
    activeBackend.value = app.renderer.type === 2 ? 'webgpu' : 'webgl'
    el.appendChild(app.canvas)

    const nativeFrameMs = await measureNativeFrameMs()
    const scene = new pixi.Container()
    const guide = new pixi.Graphics()

    guide
      .rect(0, 0, CAPACITY_WORLD_WIDTH, CAPACITY_WORLD_HEIGHT)
      .stroke({ color: 0x334155, alpha: 0.4, width: 1 })
    for (let x = 0; x <= CAPACITY_WORLD_WIDTH; x += 90) {
      guide
        .moveTo(x, 0)
        .lineTo(x, CAPACITY_WORLD_HEIGHT)
        .stroke({ color: 0x334155, alpha: 0.16, width: 1 })
    }
    for (let y = 0; y <= CAPACITY_WORLD_HEIGHT; y += 76) {
      guide
        .moveTo(0, y)
        .lineTo(CAPACITY_WORLD_WIDTH, y)
        .stroke({ color: 0x334155, alpha: 0.16, width: 1 })
    }

    scene.pivot.set(CAPACITY_WORLD_WIDTH / 2, CAPACITY_WORLD_HEIGHT / 2)
    scene.addChild(guide)
    app.stage.addChild(scene)

    const heatmap: HeatmapLayerLike = new HeatmapLayer({
      width: CAPACITY_WORLD_WIDTH,
      height: CAPACITY_WORLD_HEIGHT,
      radius: CAPACITY_RADIUS,
      minZoom: 0.2,
      maxZoom: 8,
      maxIntensity: fixedMaxIntensity(benchmarkTarget.value),
      toneMapping: 'linear',
      accumulationPrecision: 'balanced',
      aggregation: false,
      worker: false,
      resolution: 1,
    })

    scene.addChild(heatmap as never)

    let screenWidth = app.screen.width
    let screenHeight = app.screen.height
    let baseScale = Math.min(
      screenWidth / CAPACITY_WORLD_WIDTH,
      screenHeight / CAPACITY_WORLD_HEIGHT,
    )
    const camera: InteractionCamera = createManualCamera({
      canvas: app.canvas,
      container: scene,
      screenWidth,
      screenHeight,
      initialScale: baseScale,
      minScale: 0.2,
      maxScale: 8,
    })
    const selectManualPointerCamera = (event: PointerEvent) => {
      if (event.pointerType !== 'mouse' || event.button === 1) {
        cameraMode.value = 'manual'
      }
    }
    const selectManualWheelCamera = (event: WheelEvent) => {
      if (event.ctrlKey || event.metaKey) cameraMode.value = 'manual'
    }

    app.canvas.addEventListener('pointerdown', selectManualPointerCamera, true)
    app.canvas.addEventListener('wheel', selectManualWheelCamera, true)

    let disposed = false
    let ready = false
    let resetRevision = 0
    let frame = 0
    let dynamicFrames = 0
    let warmupFrames = 0
    let motionStartedAt = performance.now()
    let dynamicSource: Float32Array | undefined
    let frameIntervals: number[] = []
    let generationEma = 0
    let ingestionEma = 0
    let updateEma = 0

    const resetStats = () => {
      stats.sourcePoints = 0
      stats.gpuSplats = 0
      stats.preparedPoints = 0
      stats.rawBytes = benchmarkTarget.value * RAW_BYTES_PER_POINT
      stats.nativeHz = 1000 / nativeFrameMs
      stats.fps = 0
      stats.frameP95 = 0
      stats.frameP99 = 0
      stats.droppedFrameRatio = 0
      stats.updateMs = 0
      stats.ingestionMs = 0
      stats.generationMs = 0
      stats.preparationMs = 0
      stats.samples = 0
      stats.status = 'preparing'
      frameIntervals = []
      warmupFrames = 0
      generationEma = 0
      ingestionEma = 0
      updateEma = 0
    }

    const syncPointCounts = () => {
      stats.sourcePoints = heatmap.pointCount
      stats.gpuSplats = heatmap.renderPointCount
    }

    const reset = async () => {
      const revision = ++resetRevision
      const target = benchmarkTarget.value
      const mode = benchmarkMode.value
      const preparationStartedAt = performance.now()
      let generated = 0
      let generationTotal = 0
      let ingestionTotal = 0
      let batches = 0

      ready = false
      dynamicFrames = 0
      dynamicSource = undefined
      heatmap.clear()
      heatmap.setMaxIntensity(fixedMaxIntensity(target))
      resetStats()
      await nextFrame()

      if (revision !== resetRevision || disposed) return

      if (mode === 'static') {
        const batch = new Float32Array(
          Math.min(CAPACITY_BATCH_SIZE, target) * 3,
        )

        while (generated < target) {
          const count = Math.min(CAPACITY_BATCH_SIZE, target - generated)
          const generationMs = fillCapacityPoints(
            batch,
            count,
            generated,
            0,
          )
          const ingestionStartedAt = performance.now()

          heatmap.addPoints(batch, count)

          const ingestionMs = performance.now() - ingestionStartedAt
          const updateStartedAt = performance.now()

          heatmap.update(app.renderer)
          app.render()

          generationTotal += generationMs
          ingestionTotal += ingestionMs
          generated += count
          batches++
          stats.preparedPoints = generated
          stats.generationMs = generationTotal / batches
          stats.ingestionMs = ingestionTotal / batches
          stats.updateMs = performance.now() - updateStartedAt
          syncPointCounts()

          await nextFrame()
          if (revision !== resetRevision || disposed) return
        }
      } else {
        dynamicSource = new Float32Array(target * 3)

        while (generated < target) {
          const count = Math.min(CAPACITY_BATCH_SIZE, target - generated)
          const targetView = dynamicSource.subarray(
            generated * 3,
            (generated + count) * 3,
          )

          generationTotal += fillCapacityPoints(
            targetView,
            count,
            generated,
            0,
          )
          generated += count
          batches++
          stats.preparedPoints = generated
          stats.generationMs = generationTotal / batches
          await nextFrame()
          if (revision !== resetRevision || disposed) return
        }

        const ingestionStartedAt = performance.now()

        heatmap.setRaw(dynamicSource, target)
        stats.ingestionMs = performance.now() - ingestionStartedAt

        const updateStartedAt = performance.now()

        heatmap.update(app.renderer)
        app.render()
        stats.updateMs = performance.now() - updateStartedAt
        syncPointCounts()
      }

      if (
        heatmap.pointCount !== target ||
        heatmap.renderPointCount !== target
      ) {
        throw new Error(
          `capacity contract failed: source=${heatmap.pointCount}, splats=${heatmap.renderPointCount}, target=${target}`,
        )
      }

      stats.preparationMs = performance.now() - preparationStartedAt
      stats.status = 'warming'
      motionStartedAt = performance.now()
      frame = 0
      ready = true
    }

    const runReset = () => {
      void reset().catch((caught) => {
        if (disposed) return

        ready = false
        error.value =
          caught instanceof Error ? caught.message : String(caught)
      })
    }

    resetBenchmark = runReset

    app.ticker.add((ticker) => {
      if (!ready) return

      frame++

      if (cameraMode.value === 'auto') {
        const elapsedSeconds =
          (performance.now() - motionStartedAt) / 1_000
        const phase = elapsedSeconds * (Math.PI / 4)
        const zoomProgress = (Math.sin(phase) + 1) / 2
        const scaleFactor = Math.exp(
          Math.log(0.6) +
            zoomProgress * (Math.log(6) - Math.log(0.6)),
        )

        scene.scale.set(baseScale * scaleFactor)
        scene.position.set(
          screenWidth / 2 + Math.sin(phase * 0.73) * 110,
          screenHeight / 2 + Math.cos(phase * 0.51) * 60,
        )
      }

      const zoomFactor = scene.scale.x / baseScale

      heatmap.setMaxIntensity(
        fixedMaxIntensity(benchmarkTarget.value) /
          Math.max(zoomFactor * zoomFactor, 1e-4),
      )

      let generationMs = 0
      let ingestionMs = 0

      if (benchmarkMode.value === 'dynamic' && dynamicSource) {
        generationMs = fillCapacityPoints(
          dynamicSource,
          benchmarkTarget.value,
          0,
          frame,
        )
        const ingestionStartedAt = performance.now()

        heatmap.setRaw(dynamicSource, benchmarkTarget.value)
        ingestionMs = performance.now() - ingestionStartedAt
        dynamicFrames++
      }

      const updateStartedAt = performance.now()

      heatmap.update(app.renderer)

      const updateMs = performance.now() - updateStartedAt

      generationEma =
        generationEma === 0
          ? generationMs
          : generationEma * 0.9 + generationMs * 0.1
      ingestionEma =
        ingestionEma === 0
          ? ingestionMs
          : ingestionEma * 0.9 + ingestionMs * 0.1
      updateEma =
        updateEma === 0 ? updateMs : updateEma * 0.9 + updateMs * 0.1

      if (warmupFrames < WARMUP_FRAMES) {
        warmupFrames++
        stats.status = 'warming'
      } else {
        frameIntervals.push(ticker.deltaMS)
        if (frameIntervals.length > FRAME_WINDOW) frameIntervals.shift()
      }

      if (frame % METRIC_UPDATE_INTERVAL === 0) {
        const summary = summarizeFrames(frameIntervals)
        const dropThreshold = nativeFrameMs * 1.5
        const droppedFrames = frameIntervals.filter(
          (interval) => interval > dropThreshold,
        ).length

        stats.samples = frameIntervals.length
        stats.fps = summary.median > 0 ? 1_000 / summary.median : 0
        stats.frameP95 = summary.p95
        stats.frameP99 = summary.p99
        stats.droppedFrameRatio =
          frameIntervals.length > 0
            ? droppedFrames / frameIntervals.length
            : 0
        stats.generationMs =
          benchmarkMode.value === 'dynamic'
            ? generationEma
            : stats.generationMs
        stats.ingestionMs =
          benchmarkMode.value === 'dynamic'
            ? ingestionEma
            : stats.ingestionMs
        stats.updateMs = updateEma
        syncPointCounts()

        if (frameIntervals.length < 120) {
          stats.status = 'measuring'
        } else {
          stats.status =
            summary.p95 <= dropThreshold &&
            stats.droppedFrameRatio <= 0.01
              ? 'smooth'
              : 'limited'
        }
      }

    })

    const observer = new ResizeObserver(() => {
      const nextWidth = app.screen.width
      const nextHeight = app.screen.height

      camera.resize(nextWidth, nextHeight)
      screenWidth = nextWidth
      screenHeight = nextHeight
      baseScale = Math.min(
        screenWidth / CAPACITY_WORLD_WIDTH,
        screenHeight / CAPACITY_WORLD_HEIGHT,
      )
    })

    observer.observe(visualHost)

    const unbindTickerVisibility = bindTickerVisibility(
      visualHost,
      app.ticker,
    )

    if (ownedGpu) {
      void ownedGpu.device.lost.then((info) => {
        if (disposed) return

        pendingBackendNotice = `WebGPU device lost: ${
          info.message || info.reason
        }. WebGL recovery is active.`
        backend.value = 'webgl'
      })
    }

    const hook = {
      app,
      heatmap,
      camera,
      scene,
      stats,
      backend: activeBackend.value,
      requestedBackend,
      get frame() {
        return frame
      },
      get mode() {
        return benchmarkMode.value
      },
      get cameraMode() {
        return cameraMode.value
      },
      get target() {
        return benchmarkTarget.value
      },
      get dynamicFrames() {
        return dynamicFrames
      },
      get sourcePoints() {
        return stats.sourcePoints
      },
      get gpuSplats() {
        return stats.gpuSplats
      },
      setMode: selectBenchmarkMode,
      setTarget: selectBenchmarkTarget,
      setCameraMode(mode: CameraMode) {
        cameraMode.value = mode
      },
      reset,
    }

    ;(window as unknown as { __capacity?: unknown }).__capacity = hook
    rebuilding.value = false
    runReset()

    cleanup = () => {
      disposed = true
      resetRevision++
      unbindTickerVisibility()
      observer.disconnect()
      app.canvas.removeEventListener(
        'pointerdown',
        selectManualPointerCamera,
        true,
      )
      app.canvas.removeEventListener('wheel', selectManualWheelCamera, true)
      camera.destroy()
      app.ticker.stop()
      resetBenchmark = undefined
      delete (window as unknown as { __capacity?: unknown }).__capacity
      app.destroy({ removeView: true }, { children: true })
      ownedGpu?.device.destroy()
    }
  } catch (caught) {
    ownedGpu?.device.destroy()
    error.value = caught instanceof Error ? caught.message : String(caught)
    rebuilding.value = false
  }
}

watch(backend, scheduleRebuild)

onMounted(() => void rebuild())

onBeforeUnmount(() => {
  clearTimeout(rebuildTimer)
  cleanup?.()
})
</script>

<template>
  <div class="overflow-hidden rounded-xl border border-neutral-800 bg-[#05070d]">
    <div ref="host" class="relative h-64 sm:h-[380px]">
      <div ref="canvasHost" class="absolute inset-0" />

      <div
        v-if="(rebuilding || stats.status === 'preparing') && !error"
        class="pointer-events-none absolute inset-0 z-10 flex flex-col items-center justify-center gap-2 bg-[#05070d]/75 text-sm text-slate-300 backdrop-blur-sm"
        aria-live="polite"
      >
        <span>Preparing {{ formatCapacityCount(benchmarkTarget) }} value-1 points</span>
        <span class="font-mono text-xs tabular-nums text-slate-500">
          {{ preparationProgress.toFixed(1) }}%
        </span>
      </div>

      <div
        v-if="error"
        class="absolute inset-0 z-10 flex items-center justify-center p-6 text-center text-sm text-slate-300"
        role="alert"
      >
        {{ error }}
      </div>

      <div
        v-if="backendNotice"
        data-testid="capacity-backend-notice"
        class="pointer-events-none absolute bottom-3 left-3 right-3 z-10 rounded-md bg-amber-950/90 px-3 py-2 text-xs text-amber-200 backdrop-blur"
      >
        {{ backendNotice }}
      </div>

      <div
        data-testid="capacity-mode-label"
        class="pointer-events-none absolute left-3 top-3 z-10 rounded-md bg-slate-950/85 px-2 py-1 font-mono text-[11px] tabular-nums text-slate-300 backdrop-blur"
      >
        {{ benchmarkMode }} · {{ cameraMode }}<span class="hidden sm:inline"> · {{ CAPACITY_RADIUS }} px</span>
      </div>

      <div
        data-testid="capacity-status-label"
        class="pointer-events-none absolute right-3 top-3 z-10 rounded-md px-2 py-1 font-mono text-[11px] tabular-nums backdrop-blur"
        :class="benchmarkStatusClass"
      >
        {{ benchmarkStatusLabel }}
      </div>

      <div
        v-if="cameraMode === 'manual'"
        class="pointer-events-none absolute bottom-3 left-3 z-10 rounded-md bg-slate-950/80 px-2 py-1 font-mono text-[11px] text-slate-400 backdrop-blur"
      >
        ⌘/Ctrl + scroll to zoom · middle-drag to pan
      </div>
    </div>

    <div class="grid grid-cols-2 border-t border-slate-800 sm:grid-cols-5">
      <div class="border-b border-r border-slate-800 px-3 py-2.5 sm:border-b-0">
        <div class="text-[11px] text-slate-500">Source points</div>
        <div class="mt-0.5 font-mono text-sm tabular-nums text-slate-100">
          {{ formatCapacityCount(stats.sourcePoints) }}
        </div>
      </div>
      <div class="border-b border-slate-800 px-3 py-2.5 sm:border-b-0 sm:border-r">
        <div class="text-[11px] text-slate-500">GPU splats</div>
        <div class="mt-0.5 font-mono text-sm tabular-nums text-slate-100">
          {{ formatCapacityCount(stats.gpuSplats) }}
        </div>
      </div>
      <div class="border-b border-r border-slate-800 px-3 py-2.5 sm:border-b-0">
        <div class="text-[11px] text-slate-500">Frame p95 / p99</div>
        <div class="mt-0.5 whitespace-nowrap font-mono text-sm tabular-nums text-slate-100">
          {{ stats.frameP95.toFixed(1) }} / {{ stats.frameP99.toFixed(1) }} ms
        </div>
      </div>
      <div class="border-b border-slate-800 px-3 py-2.5 sm:border-b-0 sm:border-r">
        <div class="text-[11px] text-slate-500">Dropped frames</div>
        <div class="mt-0.5 font-mono text-sm tabular-nums text-slate-100">
          {{ (stats.droppedFrameRatio * 100).toFixed(1) }}%
        </div>
      </div>
      <div class="col-span-2 px-3 py-2.5 sm:col-span-1">
        <div class="text-[11px] text-slate-500">FPS / native</div>
        <div class="mt-0.5 whitespace-nowrap font-mono text-sm tabular-nums text-slate-100">
          {{ stats.fps.toFixed(1) }} / {{ stats.nativeHz.toFixed(0) }} Hz
        </div>
      </div>
    </div>

    <div
      class="grid grid-cols-2 gap-x-4 gap-y-1 border-t border-slate-800 px-4 py-2.5 font-mono text-xs tabular-nums text-slate-400 sm:grid-cols-3"
    >
      <span class="whitespace-nowrap">
        <strong class="font-medium text-slate-100">{{ stats.updateMs.toFixed(2) }}</strong> ms update
      </span>
      <span class="whitespace-nowrap">
        <strong class="font-medium text-slate-100">{{ stats.ingestionMs.toFixed(2) }}</strong> ms ingest
      </span>
      <span class="whitespace-nowrap">
        <strong class="font-medium text-slate-100">{{ stats.generationMs.toFixed(2) }}</strong> ms generate
      </span>
      <span class="whitespace-nowrap">
        <strong class="font-medium text-slate-100">{{ formatCapacityBytes(stats.rawBytes) }}</strong> raw
      </span>
      <span class="whitespace-nowrap">
        <strong class="font-medium text-slate-100">{{ stats.samples }}</strong> samples
      </span>
      <span class="justify-self-end uppercase">{{ activeBackend }}</span>
    </div>

    <div
      class="grid gap-3 border-t border-slate-800 bg-slate-900/40 px-4 py-3 text-sm"
    >
      <div class="grid items-center gap-2 sm:grid-cols-[4rem_1fr]">
        <span class="text-xs font-medium text-slate-400">Points</span>
        <div
          data-testid="capacity-target"
          class="grid grid-cols-3 rounded-lg border border-slate-700 bg-slate-950 p-0.5 sm:w-fit sm:grid-cols-6"
        >
          <button
            v-for="target in CAPACITY_TARGETS"
            :key="target"
            type="button"
            class="rounded-md px-2 py-1 text-xs font-medium transition-[color,background-color,transform] active:scale-[0.96] sm:px-3"
            :class="benchmarkTarget === target
              ? 'bg-slate-100 text-slate-900'
              : 'text-slate-400 hover:text-slate-100'"
            :aria-pressed="benchmarkTarget === target"
            @click="selectBenchmarkTarget(target)"
          >
            {{ formatCapacityCount(target) }}
          </button>
        </div>
      </div>

      <div class="grid gap-3 sm:grid-cols-[4rem_1fr_auto] sm:items-center">
        <span class="text-xs font-medium text-slate-400">Workload</span>
        <div class="flex flex-wrap gap-3">
          <div
            data-testid="capacity-mode"
            class="inline-flex rounded-lg border border-slate-700 bg-slate-950 p-0.5"
          >
            <button
              v-for="option in (['static', 'dynamic'] as BenchmarkMode[])"
              :key="option"
              type="button"
              class="rounded-md px-2.5 py-1 text-xs font-medium capitalize transition-[color,background-color,transform] active:scale-[0.96]"
              :class="benchmarkMode === option
                ? 'bg-slate-100 text-slate-900'
                : 'text-slate-400 hover:text-slate-100'"
              :aria-pressed="benchmarkMode === option"
              @click="selectBenchmarkMode(option)"
            >
              {{ option }}
            </button>
          </div>

          <div
            data-testid="capacity-camera"
            class="inline-flex rounded-lg border border-slate-700 bg-slate-950 p-0.5"
          >
            <button
              v-for="option in (['auto', 'manual'] as CameraMode[])"
              :key="option"
              type="button"
              class="rounded-md px-2.5 py-1 text-xs font-medium capitalize transition-[color,background-color,transform] active:scale-[0.96]"
              :class="cameraMode === option
                ? 'bg-slate-100 text-slate-900'
                : 'text-slate-400 hover:text-slate-100'"
              :aria-pressed="cameraMode === option"
              @click="cameraMode = option"
            >
              {{ option }} camera
            </button>
          </div>

          <div
            data-testid="capacity-backend"
            class="inline-flex rounded-lg border border-slate-700 bg-slate-950 p-0.5"
          >
            <button
              v-for="option in (['webgl', 'webgpu'] as Backend[])"
              :key="option"
              type="button"
              class="rounded-md px-2.5 py-1 text-xs font-medium uppercase transition-[color,background-color,transform] active:scale-[0.96]"
              :class="backend === option
                ? 'bg-slate-100 text-slate-900'
                : 'text-slate-400 hover:text-slate-100'"
              :aria-pressed="backend === option"
              @click="backend = option"
            >
              {{ option }}
            </button>
          </div>
        </div>

        <button
          type="button"
          class="w-fit rounded-lg border border-slate-700 bg-slate-950 px-3 py-1 text-xs font-medium text-slate-300 transition-[color,transform] active:scale-[0.96] hover:text-white"
          @click="resetBenchmark?.()"
        >
          Restart sample
        </button>
      </div>
    </div>

    <div
      class="border-t border-slate-800 bg-slate-950/70 px-4 py-3 text-xs leading-relaxed text-slate-400"
    >
      <p class="max-w-[72ch] text-pretty">
        Every source record has value 1 and produces one direct GPU splat. Auto camera continuously pans while sweeping 0.6×–6× zoom. “Native smooth” requires p95 within 1.5 display intervals and at most 1.0% dropped frames.
      </p>
      <p class="mt-1.5 max-w-[72ch] text-pretty text-slate-500">
        {{ formatCapacityCount(benchmarkTarget) }} raw x/y/value input uses {{ formatCapacityBytes(rawTargetBytes) }}.
        The browser card reaches 4M; the repeatable CLI probe reaches 16M.
      </p>
    </div>
  </div>
</template>
