<script setup lang="ts">
import { useRafFn, useTimeoutFn } from "@vueuse/core"
import { useTemplateRef } from "vue"

import type { HeatmapLayerLike } from "~/utils/heatmap-contract"
import {
  AGGREGATE_CAPACITY_BATCH_SIZE,
  AGGREGATE_CAPACITY_TARGETS,
  CAPACITY_RADIUS,
  CAPACITY_WORLD_HEIGHT,
  CAPACITY_WORLD_WIDTH,
  fillAggregateCapacityPoints,
  formatCapacityBytes,
  formatCapacityCount,
  formatCapacityDuration,
  measureNativeFrameMs,
  summarizeFrames,
} from "~/utils/interactive-capacity"
import {
  createManualCamera,
  type InteractionCamera,
} from "~/utils/manual-camera"
import { bindTickerVisibility } from "~/utils/ticker-visibility"
import {
  createHighPrecisionGpu,
  type ExternalGpu,
} from "~/utils/webgpu-device"

type Backend = "webgl" | "webgpu"
type CameraMode = "auto" | "manual"
type PreparationStatus = "idle" | "preparing" | "ready" | "stopped"

const FRAME_WINDOW = 240
const WARMUP_FRAMES = 30
const METRIC_UPDATE_INTERVAL = 15
const RAW_BYTES_PER_POINT = 3 * Float32Array.BYTES_PER_ELEMENT
const CELL_SIZE = 2

const host = useTemplateRef<HTMLElement>("host")
const canvasHost = useTemplateRef<HTMLElement>("canvasHost")
const backend = ref<Backend>("webgl")
const activeBackend = ref<Backend>("webgl")
const cameraMode = ref<CameraMode>("auto")
const selectedTarget = ref<number>(1_000_000)
const activeTarget = ref<number>(1_000_000)
const error = ref("")
const backendNotice = ref("")
const rebuilding = ref(true)
const stats = reactive({
  processedRecords: 0,
  retainedNodes: 0,
  aggregateBytes: 0,
  nativeHz: 0,
  fps: 0,
  frameP95: 0,
  frameP99: 0,
  droppedFrameRatio: 0,
  updateMs: 0,
  generationMs: 0,
  ingestionMs: 0,
  preparationMs: 0,
  throughput: 0,
  etaSeconds: 0,
  samples: 0,
  status: "idle" as PreparationStatus,
})

let cleanup: (() => void) | undefined
let runSelectedTarget: (() => void) | undefined
let stopPreparation: (() => void) | undefined
let pendingBackendNotice = ""
const frameWaiters = new Set<(timestamp: number) => void>()

const { pause: pauseFrameClock, resume: resumeFrameClock } = useRafFn(
  ({ timestamp }) => {
    const waiters = [...frameWaiters]

    frameWaiters.clear()
    pauseFrameClock()
    for (const resolve of waiters) resolve(timestamp)
  },
  { immediate: false },
)

const progress = computed(() =>
  Math.min(100, (stats.processedRecords / activeTarget.value) * 100),
)
const statusLabel = computed(() => {
  const status = stats.status
  const samples = stats.samples
  const nativeHz = stats.nativeHz
  const frameP95 = stats.frameP95
  const droppedFrameRatio = stats.droppedFrameRatio

  if (status === "preparing") return "Preparing actual records"
  if (status === "ready" && samples < 120) {
    return "Measuring interaction"
  }
  if (status === "ready") {
    const nativeFrameMs = 1_000 / Math.max(nativeHz, 1)
    const smooth =
      frameP95 <= nativeFrameMs * 1.5 && droppedFrameRatio <= 0.01

    return smooth ? "Native smooth" : "Over budget"
  }
  if (status === "stopped") return "Preparation stopped"

  return "Ready to run"
})
const statusClass = computed(() => {
  const status = stats.status
  const samples = stats.samples
  const nativeHz = stats.nativeHz
  const frameP95 = stats.frameP95
  const droppedFrameRatio = stats.droppedFrameRatio

  if (status === "ready" && samples >= 120) {
    const nativeFrameMs = 1_000 / Math.max(nativeHz, 1)
    const smooth =
      frameP95 <= nativeFrameMs * 1.5 && droppedFrameRatio <= 0.01

    return smooth
      ? "bg-emerald-950/85 text-emerald-300"
      : "bg-rose-950/85 text-rose-300"
  }
  if (status === "ready") {
    return "bg-emerald-950/85 text-emerald-300"
  }
  if (status === "preparing") {
    return "bg-cyan-950/85 text-cyan-200"
  }

  return "bg-slate-950/85 text-slate-300"
})

const { start: scheduleRebuild, stop: cancelRebuild } = useTimeoutFn(
  () => void rebuild(),
  150,
  { immediate: false },
)

function nextFrame(): Promise<number> {
  return new Promise((resolve) => {
    frameWaiters.add(resolve)
    resumeFrameClock()
  })
}

function baseMaxIntensity(pointCount: number): number {
  return Math.max(64, pointCount / 1_000)
}

async function rebuild() {
  cleanup?.()
  cleanup = undefined
  error.value = ""
  backendNotice.value = pendingBackendNotice
  pendingBackendNotice = ""
  rebuilding.value = true

  const el = canvasHost.value
  const visualHost = host.value
  const requestedBackend = backend.value
  let ownedGpu: ExternalGpu | undefined

  if (!el || !visualHost) return
  el.innerHTML = ""

  try {
    const { pixi, HeatmapLayer } = await loadPixiHeatmap()
    const applicationOptions = {
      resizeTo: el,
      background: "#05070d",
      antialias: false,
      autoDensity: true,
      resolution: Math.min(window.devicePixelRatio || 1, 2),
    }
    let app = new pixi.Application()

    if (requestedBackend === "webgpu") {
      try {
        ownedGpu = await createHighPrecisionGpu()
        await app.init({
          ...applicationOptions,
          preference: ["webgpu"],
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
          preference: ["webgl"],
        })
      }
    } else {
      await app.init({
        ...applicationOptions,
        preference: ["webgl"],
      })
    }

    app.ticker.stop()
    activeBackend.value = app.renderer.type === 2 ? "webgpu" : "webgl"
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
      aggregation: false,
      aggregationCellSize: CELL_SIZE,
      pointStorage: "aggregate",
      worker: false,
      maxIntensity: baseMaxIntensity(activeTarget.value),
      toneMapping: "adaptive",
      accumulationPrecision: "balanced",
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
      if (event.pointerType !== "mouse" || event.button === 1) {
        cameraMode.value = "manual"
      }
    }
    const selectManualWheelCamera = (event: WheelEvent) => {
      if (event.ctrlKey || event.metaKey) cameraMode.value = "manual"
    }

    app.canvas.addEventListener("pointerdown", selectManualPointerCamera, true)
    app.canvas.addEventListener("wheel", selectManualWheelCamera, true)

    const source = new Float32Array(
      AGGREGATE_CAPACITY_BATCH_SIZE * 3,
    )
    let disposed = false
    let runRevision = 0
    let frame = 0
    let warmupFrames = 0
    let motionStartedAt = performance.now()
    let frameIntervals: number[] = []
    let updateEma = 0

    const resetFrameMetrics = () => {
      frameIntervals = []
      warmupFrames = 0
      stats.fps = 0
      stats.frameP95 = 0
      stats.frameP99 = 0
      stats.droppedFrameRatio = 0
      stats.samples = 0
      updateEma = 0
      motionStartedAt = performance.now()
    }

    const run = async () => {
      const revision = ++runRevision
      const target = selectedTarget.value
      const startedAt = performance.now()
      let generationTotal = 0
      let ingestionTotal = 0

      activeTarget.value = target
      heatmap.clear()
      heatmap.setMaxIntensity(baseMaxIntensity(target))
      stats.processedRecords = 0
      stats.retainedNodes = 0
      stats.aggregateBytes = heatmap.aggregateStorageBytes ?? 0
      stats.nativeHz = 1_000 / nativeFrameMs
      stats.generationMs = 0
      stats.ingestionMs = 0
      stats.preparationMs = 0
      stats.throughput = 0
      stats.etaSeconds = 0
      stats.status = "preparing"
      resetFrameMetrics()
      await nextFrame()

      while (stats.processedRecords < target) {
        if (revision !== runRevision || disposed) return

        const count = Math.min(
          AGGREGATE_CAPACITY_BATCH_SIZE,
          target - stats.processedRecords,
        )

        generationTotal += fillAggregateCapacityPoints(
          source,
          count,
          stats.processedRecords,
        )

        const ingestionStartedAt = performance.now()

        heatmap.addPoints(source, count)
        ingestionTotal += performance.now() - ingestionStartedAt
        stats.processedRecords += count
        stats.retainedNodes = heatmap.renderPointCount
        stats.aggregateBytes = heatmap.aggregateStorageBytes ?? 0
        stats.preparationMs = performance.now() - startedAt
        stats.generationMs = generationTotal
        stats.ingestionMs = ingestionTotal
        stats.throughput =
          stats.processedRecords /
          Math.max(stats.preparationMs / 1_000, 0.001)
        stats.etaSeconds =
          (target - stats.processedRecords) /
          Math.max(stats.throughput, 1)

        await nextFrame()
      }

      if (revision !== runRevision || disposed) return

      heatmap.update(app.renderer)
      app.render()
      stats.retainedNodes = heatmap.renderPointCount
      stats.aggregateBytes = heatmap.aggregateStorageBytes ?? 0
      stats.status = "ready"
      resetFrameMetrics()
    }

    const runSelected = () => {
      void run().catch((caught) => {
        if (disposed) return

        stats.status = "stopped"
        error.value =
          caught instanceof Error ? caught.message : String(caught)
      })
    }
    const stop = () => {
      if (stats.status !== "preparing") return

      runRevision++
      stats.status = "stopped"
      stats.etaSeconds = 0
    }

    runSelectedTarget = runSelected
    stopPreparation = stop

    app.ticker.add((ticker) => {
      frame++

      if (cameraMode.value === "auto") {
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
      const represented = Math.max(stats.processedRecords, 1)

      heatmap.setMaxIntensity(
        baseMaxIntensity(represented) /
          Math.max(zoomFactor * zoomFactor, 1e-4),
      )

      const updateStartedAt = performance.now()

      heatmap.update(app.renderer)

      const updateMs = performance.now() - updateStartedAt

      updateEma =
        updateEma === 0 ? updateMs : updateEma * 0.9 + updateMs * 0.1

      if (stats.status !== "ready") return

      if (warmupFrames < WARMUP_FRAMES) {
        warmupFrames++
      } else {
        frameIntervals.push(ticker.deltaMS)
        if (frameIntervals.length > FRAME_WINDOW) frameIntervals.shift()
      }

      if (frame % METRIC_UPDATE_INTERVAL !== 0) return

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
      stats.updateMs = updateEma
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
        backend.value = "webgl"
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
      get target() {
        return activeTarget.value
      },
      get selectedTarget() {
        return selectedTarget.value
      },
      get cameraMode() {
        return cameraMode.value
      },
      run: runSelected,
      stop,
      setTarget(target: number) {
        selectedTarget.value = target
      },
      setCameraMode(mode: CameraMode) {
        cameraMode.value = mode
      },
    }

    ;(
      window as unknown as { __aggregateCapacity?: unknown }
    ).__aggregateCapacity = hook
    rebuilding.value = false
    runSelected()

    cleanup = () => {
      disposed = true
      runRevision++
      unbindTickerVisibility()
      observer.disconnect()
      app.canvas.removeEventListener(
        "pointerdown",
        selectManualPointerCamera,
        true,
      )
      app.canvas.removeEventListener(
        "wheel",
        selectManualWheelCamera,
        true,
      )
      camera.destroy()
      app.ticker.stop()
      runSelectedTarget = undefined
      stopPreparation = undefined
      delete (
        window as unknown as { __aggregateCapacity?: unknown }
      ).__aggregateCapacity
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
  cancelRebuild()
  cleanup?.()
  pauseFrameClock()
  const timestamp = performance.now()

  for (const resolve of frameWaiters) resolve(timestamp)
  frameWaiters.clear()
})
</script>

<template>
  <div
    data-testid="aggregate-capacity-card"
    class="overflow-hidden rounded-xl border border-neutral-800 bg-[#05070d]"
  >
    <div ref="host" class="relative h-64 sm:h-[380px]">
      <div ref="canvasHost" class="absolute inset-0" />

      <div
        v-if="rebuilding && !error"
        class="pointer-events-none absolute inset-0 z-10 flex items-center justify-center bg-[#05070d]/75 text-sm text-slate-300 backdrop-blur-sm"
        aria-live="polite"
      >
        Initializing {{ backend.toUpperCase() }}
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
        data-testid="aggregate-backend-notice"
        class="pointer-events-none absolute bottom-3 left-3 right-3 z-10 rounded-md bg-amber-950/90 px-3 py-2 text-xs text-amber-200 backdrop-blur"
      >
        {{ backendNotice }}
      </div>

      <div
        class="pointer-events-none absolute left-3 top-3 z-10 rounded-md bg-slate-950/85 px-2 py-1 font-mono text-[11px] tabular-nums text-slate-300 backdrop-blur"
      >
        unit records · {{ cameraMode }}<span class="hidden sm:inline"> · {{ CELL_SIZE }} px grid</span>
      </div>

      <div
        data-testid="aggregate-status"
        class="pointer-events-none absolute right-3 top-3 z-10 rounded-md px-2 py-1 font-mono text-[11px] tabular-nums backdrop-blur"
        :class="statusClass"
      >
        {{ statusLabel }}
      </div>

      <div
        v-if="cameraMode === 'manual'"
        class="pointer-events-none absolute bottom-3 left-3 z-10 rounded-md bg-slate-950/80 px-2 py-1 font-mono text-[11px] text-slate-400 backdrop-blur"
      >
        ⌘/Ctrl + scroll to zoom · middle-drag to pan
      </div>
    </div>

    <div class="h-1 bg-slate-900">
      <div
        class="h-full bg-cyan-400 transition-[width] duration-150"
        :style="{ width: `${progress}%` }"
      />
    </div>

    <div class="grid grid-cols-2 border-t border-slate-800 sm:grid-cols-5">
      <div class="border-b border-r border-slate-800 px-3 py-2.5 sm:border-b-0">
        <div class="text-[11px] text-slate-500">Processed records</div>
        <div class="mt-0.5 font-mono text-sm tabular-nums text-slate-100">
          {{ formatCapacityCount(stats.processedRecords) }}
        </div>
      </div>
      <div class="border-b border-slate-800 px-3 py-2.5 sm:border-b-0 sm:border-r">
        <div class="text-[11px] text-slate-500">GPU nodes</div>
        <div class="mt-0.5 font-mono text-sm tabular-nums text-slate-100">
          {{ formatCapacityCount(stats.retainedNodes) }}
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
        <div class="text-[11px] text-slate-500">Prep rate</div>
        <div class="mt-0.5 whitespace-nowrap font-mono text-sm tabular-nums text-slate-100">
          {{ formatCapacityCount(stats.throughput) }}/s
        </div>
      </div>
    </div>

    <div
      class="grid grid-cols-2 gap-x-4 gap-y-1 border-t border-slate-800 px-4 py-2.5 font-mono text-xs tabular-nums text-slate-400 sm:grid-cols-4"
    >
      <span class="whitespace-nowrap">
        <strong class="font-medium text-slate-100">{{ stats.updateMs.toFixed(2) }}</strong> ms update
      </span>
      <span class="whitespace-nowrap">
        <strong class="font-medium text-slate-100">{{ formatCapacityDuration(stats.ingestionMs / 1_000) }}</strong> ingest
      </span>
      <span class="whitespace-nowrap">
        <strong class="font-medium text-slate-100">{{ formatCapacityDuration(stats.generationMs / 1_000) }}</strong> generate
      </span>
      <span class="whitespace-nowrap">
        <strong class="font-medium text-slate-100">{{ formatCapacityDuration(stats.preparationMs / 1_000) }}</strong> prepare
      </span>
      <span class="whitespace-nowrap">
        <strong class="font-medium text-slate-100">{{ formatCapacityDuration(stats.etaSeconds) }}</strong> ETA
      </span>
      <span class="whitespace-nowrap">
        <strong class="font-medium text-slate-100">{{ formatCapacityBytes(stats.aggregateBytes) }}</strong> aggregate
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
        <span class="text-xs font-medium text-slate-400">Records</span>
        <div
          data-testid="aggregate-target"
          class="grid grid-cols-3 rounded-lg border border-slate-700 bg-slate-950 p-0.5 sm:w-fit"
        >
          <button
            v-for="target in AGGREGATE_CAPACITY_TARGETS"
            :key="target"
            type="button"
            class="rounded-md px-2 py-1 text-xs font-medium transition-[color,background-color,transform] active:scale-[0.96] sm:px-3"
            :class="selectedTarget === target
              ? 'bg-slate-100 text-slate-900'
              : 'text-slate-400 hover:text-slate-100'"
            :aria-pressed="selectedTarget === target"
            @click="selectedTarget = target"
          >
            {{ formatCapacityCount(target) }}
          </button>
        </div>
      </div>

      <div class="flex flex-wrap items-center gap-3">
        <span class="w-13 text-xs font-medium text-slate-400">Control</span>

        <div
          data-testid="aggregate-camera"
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
          data-testid="aggregate-backend"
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

        <button
          v-if="stats.status !== 'preparing'"
          type="button"
          class="rounded-lg border border-cyan-800 bg-cyan-950/80 px-3 py-1 text-xs font-medium text-cyan-200 transition-[color,transform] active:scale-[0.96] hover:text-white"
          @click="runSelectedTarget?.()"
        >
          Process {{ formatCapacityCount(selectedTarget) }}
        </button>
        <button
          v-else
          type="button"
          class="rounded-lg border border-slate-700 bg-slate-950 px-3 py-1 text-xs font-medium text-slate-300 transition-[color,transform] active:scale-[0.96] hover:text-white"
          @click="stopPreparation?.()"
        >
          Stop
        </button>
      </div>
    </div>

    <div
      class="border-t border-slate-800 bg-slate-950/70 px-4 py-3 text-xs leading-relaxed text-slate-400"
    >
      <p class="max-w-[76ch] text-pretty">
        Every loop iteration feeds one value-1 record through <code>addPoints()</code>. The reusable {{ formatCapacityBytes(AGGREGATE_CAPACITY_BATCH_SIZE * RAW_BYTES_PER_POINT) }} batch bounds input memory; a {{ CELL_SIZE }} px Cloud-in-Cell grid retains every contribution for camera interaction.
      </p>
      <p class="mt-1.5 max-w-[76ch] text-pretty text-slate-500">
        The fixture combines 75% uniform coverage with 25% clustered hotspots, keeping all 69,504 grid nodes occupied while preserving a readable density range. The live ladder ends at 1B actual records and reports measured preparation ETA before the mixed 0.6×–6× zoom/pan probe.
      </p>
    </div>
  </div>
</template>
