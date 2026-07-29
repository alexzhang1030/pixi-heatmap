<script setup lang="ts">
import type { HeatmapLayerLike } from '~/utils/heatmap-contract'
import { bindTickerVisibility } from '~/utils/ticker-visibility'
import {
  createHighPrecisionGpu,
  type ExternalGpu,
} from '~/utils/webgpu-device'

type Backend = 'webgl' | 'webgpu'
type BenchmarkMode = 'static' | 'dynamic'
type BenchmarkStatus = 'preparing' | 'ready' | 'running'

const WORLD_WIDTH = 720
const WORLD_HEIGHT = 380
const REPRESENTATIVES_PER_BATCH = 250_000
const STATIC_BATCH_LIMIT = 16
const TARGET_OPTIONS = [
  1_000_000,
  100_000_000,
  1_000_000_000,
  100_000_000_000,
] as const
const ANGLE_STEPS = 4096
const ANGLE_MASK = ANGLE_STEPS - 1

const host = ref<HTMLElement | null>(null)
const canvasHost = ref<HTMLElement | null>(null)
const backend = ref<Backend>('webgl')
const activeBackend = ref<Backend>('webgl')
const benchmarkMode = ref<BenchmarkMode>('static')
const benchmarkTarget = ref<number>(1_000_000_000)
const error = ref('')
const backendNotice = ref('')
const rebuilding = ref(true)
const stats = reactive({
  represented: 0,
  preparedRecords: 0,
  retainedNodes: 0,
  retainedMiB: 0,
  fps: 0,
  updateMs: 0,
  generationMs: 0,
  recordsPerSecond: 0,
  status: 'preparing' as BenchmarkStatus,
})

let cleanup: (() => void) | undefined
let rebuildTimer: ReturnType<typeof setTimeout> | undefined
let resetBenchmark: (() => void) | undefined
let pendingBackendNotice = ''

function formatCount(value: number): string {
  if (value >= 1e9) {
    const billions = value / 1e9

    return `${Number.isInteger(billions) ? billions.toFixed(0) : billions.toFixed(2)}B`
  }
  if (value >= 1e6) {
    const millions = value / 1e6

    return `${Number.isInteger(millions) ? millions.toFixed(0) : millions.toFixed(1)}M`
  }
  if (value >= 1e3) {
    return `${(value / 1e3).toFixed(value >= 100_000 ? 0 : 1)}k`
  }
  return Math.round(value).toString()
}

const progress = computed(() =>
  Math.min(100, (stats.represented / benchmarkTarget.value) * 100),
)

function selectBenchmarkMode(mode: BenchmarkMode) {
  benchmarkMode.value = mode
  resetBenchmark?.()
}

function selectBenchmarkTarget(target: number) {
  benchmarkTarget.value = target
  resetBenchmark?.()
}

function staticBatchCount(target: number): number {
  return Math.min(
    STATIC_BATCH_LIMIT,
    Math.ceil(target / REPRESENTATIVES_PER_BATCH),
  )
}

function mulberry32(seed: number) {
  let state = seed

  return () => {
    state |= 0
    state = (state + 0x6d2b79f5) | 0

    let value = Math.imul(state ^ (state >>> 15), 1 | state)

    value =
      (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value

    return ((value ^ (value >>> 14)) >>> 0) / 4294967296
  }
}

function createFlowSource() {
  const data = new Float32Array(REPRESENTATIVES_PER_BATCH * 3)
  const phase = new Uint16Array(REPRESENTATIVES_PER_BATCH)
  const radius = new Float32Array(REPRESENTATIVES_PER_BATCH)
  const speed = new Uint8Array(REPRESENTATIVES_PER_BATCH)
  const cosine = new Float32Array(ANGLE_STEPS)
  const sine = new Float32Array(ANGLE_STEPS)
  const random = mulberry32(0x51f15e)

  for (let index = 0; index < ANGLE_STEPS; index++) {
    const angle = (index / ANGLE_STEPS) * Math.PI * 2

    cosine[index] = Math.cos(angle)
    sine[index] = Math.sin(angle)
  }
  for (let index = 0; index < REPRESENTATIVES_PER_BATCH; index++) {
    const arm = index & 3
    const normalizedRadius = random() ** 0.8
    const jitter = Math.round((random() - 0.5) * 220)

    radius[index] = 18 + normalizedRadius * 168
    phase[index] =
      (arm * (ANGLE_STEPS / 4) +
        normalizedRadius * 1550 +
        jitter) &
      ANGLE_MASK
    speed[index] = 2 + (index & 1)
  }

  return {
    data,
    fill(frame: number, weight: number, moving: boolean) {
      const start = performance.now()
      const orbit = Math.sin(frame * 0.018) * 28
      const centerY = WORLD_HEIGHT / 2
      const leftX = WORLD_WIDTH * 0.36 + orbit
      const rightX = WORLD_WIDTH * 0.64 - orbit
      const staticOffset = (frame * 71) & ANGLE_MASK

      for (let index = 0; index < REPRESENTATIVES_PER_BATCH; index++) {
        const group = index & 1
        const nextPhase = moving
          ? (phase[index]! + speed[index]!) & ANGLE_MASK
          : (phase[index]! + staticOffset) & ANGLE_MASK
        const angleIndex =
          group === 0
            ? nextPhase
            : (ANGLE_STEPS - nextPhase) & ANGLE_MASK
        const pointRadius = radius[index]!
        const offset = index * 3

        if (moving) phase[index] = nextPhase
        data[offset] =
          (group === 0 ? leftX : rightX) +
          cosine[angleIndex]! * pointRadius
        data[offset + 1] =
          centerY +
          sine[angleIndex]! * pointRadius * 0.62 +
          (group === 0 ? -18 : 18)
        data[offset + 2] = weight
      }

      return performance.now() - start
    },
  }
}

function scheduleRebuild() {
  clearTimeout(rebuildTimer)
  rebuildTimer = setTimeout(() => void rebuild(), 150)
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
    activeBackend.value = app.renderer.type === 2 ? 'webgpu' : 'webgl'
    el.appendChild(app.canvas)

    const scene = new pixi.Container()
    const guide = new pixi.Graphics()

    guide
      .rect(0, 0, WORLD_WIDTH, WORLD_HEIGHT)
      .stroke({ color: 0x334155, alpha: 0.35, width: 1 })
    for (let x = 0; x <= WORLD_WIDTH; x += 90) {
      guide
        .moveTo(x, 0)
        .lineTo(x, WORLD_HEIGHT)
        .stroke({ color: 0x334155, alpha: 0.15, width: 1 })
    }
    for (let y = 0; y <= WORLD_HEIGHT; y += 76) {
      guide
        .moveTo(0, y)
        .lineTo(WORLD_WIDTH, y)
        .stroke({ color: 0x334155, alpha: 0.15, width: 1 })
    }
    scene.addChild(guide)
    app.stage.addChild(scene)

    const heatmap: HeatmapLayerLike = new HeatmapLayer({
      width: WORLD_WIDTH,
      height: WORLD_HEIGHT,
      radius: 5,
      gradient: {
        0: 'transparent',
        0.2: '#172554',
        0.45: '#2563eb',
        0.68: '#22d3ee',
        0.84: '#facc15',
        1: '#f8fafc',
      },
      maxIntensity: benchmarkTarget.value / 500,
      toneMapping: 'adaptive',
      minOpacity: 0.04,
      accumulationPrecision: 'high',
      resolution: 1,
      aggregationCellSize: 2,
      pointStorage: 'aggregate',
    })
    const source = createFlowSource()

    scene.addChild(heatmap as never)

    const layoutScene = () => {
      const scale = Math.min(
        app.screen.width / WORLD_WIDTH,
        app.screen.height / WORLD_HEIGHT,
      )

      scene.scale.set(scale)
      scene.position.set(
        (app.screen.width - WORLD_WIDTH * scale) / 2,
        (app.screen.height - WORLD_HEIGHT * scale) / 2,
      )
    }
    layoutScene()

    let frame = 0
    let preparedBatches = 0
    let updateEma = 0
    let generationEma = 0
    let fpsEma = 0
    let throughputEma = 0
    let preparationStartedAt = performance.now()
    let staticPreparationThroughput = 0

    const syncPublicStats = () => {
      stats.retainedNodes = heatmap.renderPointCount
      stats.retainedMiB = (heatmap.aggregateStorageBytes ?? 0) / 1024 / 1024
    }

    const reset = () => {
      heatmap.clear()
      heatmap.setMaxIntensity(benchmarkTarget.value / 500)
      preparedBatches = 0
      stats.represented = 0
      stats.preparedRecords = 0
      stats.retainedNodes = 0
      stats.updateMs = 0
      stats.generationMs = 0
      stats.recordsPerSecond = 0
      stats.status =
        benchmarkMode.value === 'dynamic' ? 'running' : 'preparing'
      updateEma = 0
      generationEma = 0
      throughputEma = 0
      preparationStartedAt = performance.now()
      staticPreparationThroughput = 0
    }

    const runInputStep = () => {
      const target = benchmarkTarget.value
      const dynamic = benchmarkMode.value === 'dynamic'
      const totalBatches = staticBatchCount(target)
      const pointWeight = dynamic
        ? target / REPRESENTATIVES_PER_BATCH
        : target / (totalBatches * REPRESENTATIVES_PER_BATCH)
      const generationMs = source.fill(frame, pointWeight, dynamic)
      const updateStart = performance.now()

      if (dynamic) {
        heatmap.setRaw(source.data, REPRESENTATIVES_PER_BATCH)
      } else {
        heatmap.addPoints(source.data, REPRESENTATIVES_PER_BATCH)
        preparedBatches++
      }
      heatmap.update(app.renderer)

      const updateMs = performance.now() - updateStart
      stats.represented = Math.min(target, heatmap.totalWeight)
      stats.preparedRecords = dynamic
        ? stats.preparedRecords + REPRESENTATIVES_PER_BATCH
        : preparedBatches * REPRESENTATIVES_PER_BATCH
      if (!dynamic) {
        staticPreparationThroughput =
          stats.preparedRecords /
          Math.max(
            (performance.now() - preparationStartedAt) / 1000,
            0.001,
          )
      }
      stats.status =
        dynamic
          ? 'running'
          : preparedBatches < totalBatches
            ? 'preparing'
            : 'ready'
      syncPublicStats()

      return { generationMs, updateMs }
    }

    resetBenchmark = reset
    reset()
    const initial = runInputStep()

    updateEma = initial.updateMs
    generationEma = initial.generationMs
    app.render()

    app.ticker.add((ticker) => {
      frame++

      const shouldInput =
        benchmarkMode.value === 'dynamic' || stats.status !== 'ready'
      const measured = shouldInput
        ? runInputStep()
        : { generationMs: 0, updateMs: 0 }
      const fps = 1000 / Math.max(ticker.deltaMS, 0.01)
      const recordsPerSecond = shouldInput
        ? REPRESENTATIVES_PER_BATCH * fps
        : 0

      generationEma =
        generationEma * 0.9 + measured.generationMs * 0.1
      updateEma = updateEma * 0.9 + measured.updateMs * 0.1
      fpsEma = fpsEma === 0 ? fps : fpsEma * 0.9 + fps * 0.1
      throughputEma =
        throughputEma * 0.9 + recordsPerSecond * 0.1

      if (frame % 10 === 0) {
        stats.fps = Math.round(fpsEma)
        stats.updateMs = Math.round(updateEma * 100) / 100
        stats.generationMs = Math.round(generationEma * 100) / 100
        stats.recordsPerSecond = Math.round(
          benchmarkMode.value === 'dynamic'
            ? throughputEma
            : staticPreparationThroughput,
        )
      }
    })

    const observer = new ResizeObserver(layoutScene)

    observer.observe(visualHost)

    const unbindTickerVisibility = bindTickerVisibility(
      visualHost,
      app.ticker,
    )
    let disposed = false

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
      stats,
      backend: activeBackend.value,
      requestedBackend,
      get frame() {
        return frame
      },
      get mode() {
        return benchmarkMode.value
      },
      get target() {
        return benchmarkTarget.value
      },
      get represented() {
        return stats.represented
      },
      get preparedRecords() {
        return stats.preparedRecords
      },
      get retainedNodes() {
        return stats.retainedNodes
      },
      setMode: selectBenchmarkMode,
      setTarget: selectBenchmarkTarget,
      reset,
    }

    ;(window as unknown as { __stress?: unknown }).__stress = hook
    rebuilding.value = false

    cleanup = () => {
      disposed = true
      unbindTickerVisibility()
      observer.disconnect()
      app.ticker.stop()
      resetBenchmark = undefined
      delete (window as unknown as { __stress?: unknown }).__stress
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
        v-if="rebuilding && !error"
        class="pointer-events-none absolute inset-0 z-10 flex items-center justify-center text-sm text-slate-500"
      >
        preparing aggregate field…
      </div>
      <div
        v-if="error"
        class="absolute inset-0 z-10 flex items-center justify-center p-6 text-center text-sm text-slate-400"
      >
        {{ error }}
      </div>
      <div
        v-if="backendNotice"
        data-testid="stress-backend-notice"
        class="pointer-events-none absolute bottom-3 left-3 right-3 z-10 rounded-md bg-amber-950/90 px-3 py-2 text-xs text-amber-200 backdrop-blur"
      >
        {{ backendNotice }}
      </div>
      <div
        data-testid="stress-mode-label"
        class="pointer-events-none absolute left-3 top-3 z-10 rounded-md bg-slate-950/80 px-2 py-1 font-mono text-[11px] text-slate-400 backdrop-blur"
      >
        {{ benchmarkMode }} · {{ stats.status }}
      </div>
      <div
        data-testid="stress-active-label"
        class="pointer-events-none absolute right-3 top-3 z-10 rounded-md bg-slate-950/80 px-2 py-1 font-mono text-[11px] text-slate-400 backdrop-blur"
      >
        {{ formatCount(stats.represented) }} co-visible
      </div>
    </div>

    <div class="h-0.5 w-full bg-slate-800">
      <div
        class="h-full bg-cyan-400 transition-[width] duration-300"
        :style="{ width: `${progress}%` }"
      />
    </div>

    <div
      class="grid grid-cols-2 items-center gap-x-4 gap-y-1 border-t border-slate-800 px-4 py-2.5 font-mono text-xs text-slate-400 sm:flex sm:flex-wrap"
    >
      <span class="col-span-2 whitespace-nowrap sm:col-span-1">
        <strong class="font-medium text-slate-100">{{ formatCount(stats.represented) }}</strong> / {{ formatCount(benchmarkTarget) }} co-visible
      </span>
      <span class="whitespace-nowrap">
        <strong class="font-medium text-slate-100">{{ formatCount(stats.preparedRecords) }}</strong> reps
      </span>
      <span class="whitespace-nowrap">
        <strong class="font-medium text-slate-100">{{ formatCount(stats.retainedNodes) }}</strong> nodes
      </span>
      <span><strong class="font-medium text-slate-100">{{ stats.fps }}</strong> fps</span>
      <span class="whitespace-nowrap"><strong class="font-medium text-slate-100">{{ stats.updateMs.toFixed(2) }}</strong> ms update</span>
      <span class="whitespace-nowrap"><strong class="font-medium text-slate-100">{{ stats.generationMs.toFixed(2) }}</strong> ms generate</span>
      <span class="whitespace-nowrap"><strong class="font-medium text-slate-100">{{ formatCount(stats.recordsPerSecond) }}</strong> reps/s</span>
      <span class="whitespace-nowrap"><strong class="font-medium text-slate-100">{{ stats.retainedMiB.toFixed(1) }}</strong> MiB</span>
      <span class="justify-self-end uppercase sm:ml-auto">{{ activeBackend }}</span>
    </div>

    <div
      class="grid gap-3 border-t border-slate-800 bg-slate-900/40 px-4 py-3 text-sm sm:flex sm:flex-wrap sm:items-center sm:gap-x-5"
    >
      <div class="grid min-w-0 grid-cols-[auto_1fr] items-center gap-3 sm:contents">
        <span class="text-xs font-medium text-slate-400">Target</span>
        <div
          data-testid="stress-target"
          class="grid min-w-0 grid-cols-4 rounded-lg border border-slate-700 bg-slate-950 p-0.5 sm:flex-none"
        >
          <button
            v-for="target in TARGET_OPTIONS"
            :key="target"
            type="button"
            class="rounded-md px-2 py-1 text-xs font-medium transition-colors sm:px-3"
            :class="benchmarkTarget === target
              ? 'bg-slate-100 text-slate-900'
              : 'text-slate-400 hover:text-slate-100'"
            :aria-pressed="benchmarkTarget === target"
            @click="selectBenchmarkTarget(target)"
          >
            {{ formatCount(target) }}
          </button>
        </div>
      </div>

      <div class="grid min-w-0 grid-cols-[auto_1fr] items-center gap-3 sm:contents">
        <span class="text-xs font-medium text-slate-400">Mode</span>
        <div
          data-testid="stress-mode"
          class="inline-flex w-fit rounded-lg border border-slate-700 bg-slate-950 p-0.5"
        >
          <button
            v-for="option in (['static', 'dynamic'] as BenchmarkMode[])"
            :key="option"
            type="button"
            class="rounded-md px-2.5 py-1 text-xs font-medium capitalize transition-colors"
            :class="benchmarkMode === option
              ? 'bg-slate-100 text-slate-900'
              : 'text-slate-400 hover:text-slate-100'"
            :aria-pressed="benchmarkMode === option"
            @click="selectBenchmarkMode(option)"
          >
            {{ option }}
          </button>
        </div>
      </div>

      <div class="grid min-w-0 grid-cols-[auto_1fr] items-center gap-3 sm:contents">
        <span class="text-xs font-medium text-slate-400">Backend</span>
        <div
          data-testid="stress-backend"
          class="inline-flex w-fit rounded-lg border border-slate-700 bg-slate-950 p-0.5"
        >
          <button
            v-for="option in (['webgl', 'webgpu'] as Backend[])"
            :key="option"
            type="button"
            class="rounded-md px-2.5 py-1 text-xs font-medium uppercase transition-colors"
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
        class="justify-self-end rounded-lg border border-slate-700 bg-slate-950 px-3 py-1 text-xs font-medium text-slate-300 transition-colors hover:text-white sm:ml-auto"
        @click="resetBenchmark?.()"
      >
        Restart
      </button>
    </div>
  </div>
</template>
