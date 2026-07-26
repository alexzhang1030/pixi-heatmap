<script setup lang="ts">
import type { HeatmapLayerLike } from '~/utils/heatmap-contract'
import { bindTickerVisibility } from '~/utils/ticker-visibility'

/**
 * Streaming stress test: raw points are sampled from the NASA Black Marble
 * night-lights density, binned into 0.5° cells on the main thread, and the
 * weighted cells are re-fed to the layer continuously. Direct mode splats
 * the compact cell buffer; Worker mode runs aggregation off-thread before
 * the same GPU pass. The raw counter climbs to one billion.
 *
 * The whole map lives in a pixi-viewport (2048×1024 world units), so
 * ctrl/⌘+scroll zooms, middle-drag pans and touch pinch works — the layer
 * follows through its worldTransform with zero wiring.
 */

const TARGET = 1_000_000_000
const DENSITY_W = 1024
const DENSITY_H = 512
const CELL_W = 720 // 0.5° grid
const CELL_H = 360
const WORLD_W = 2048
const WORLD_H = 1024
const RATES = [100_000, 500_000, 1_000_000]
const WORKER_SYNC_MS = 100

const host = ref<HTMLElement | null>(null)
const failed = ref(false)
const running = ref(true)
const done = ref(false)
const rate = ref(500_000)
const worker = ref(false)
const stats = reactive({ ingested: 0, cells: 0, fps: 0, updateMs: 0, ingestMs: 0, zoom: 1 })

let cleanup: (() => void) | undefined
let resetFn: (() => void) | undefined
let replaceHeatmap: (() => void) | undefined

function formatCount(v: number): string {
  if (v >= 1e9) return `${(v / 1e9).toFixed(2)}B`
  if (v >= 1e6) return `${(v / 1e6).toFixed(1)}M`
  return `${(v / 1e3).toFixed(0)}k`
}

const progress = computed(() => Math.min(100, (stats.ingested / TARGET) * 100))

/** mulberry32 — Math.random is the bottleneck at 1M samples/frame. */
function mulberry32(seed: number) {
  let a = seed
  return () => {
    a |= 0
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** Vose's alias method over the non-zero density pixels: O(1) per sample. */
function buildAlias(weights: Uint8Array) {
  const pix: number[] = []
  for (let i = 0; i < weights.length; i += 4) {
    if (weights[i]! > 0) pix.push(i / 4)
  }
  const n = pix.length
  const prob = new Float32Array(n)
  const alias = new Uint32Array(n)
  const scaled = pix.map((p) => (weights[p * 4]! / 255) * n)
  const small: number[] = []
  const large: number[] = []
  for (let i = 0; i < n; i++) (scaled[i]! < 1 ? small : large).push(i)
  while (small.length && large.length) {
    const s = small.pop()!
    const l = large.pop()!
    prob[s] = scaled[s]!
    alias[s] = l
    scaled[l] = scaled[l]! - (1 - scaled[s]!)
    ;(scaled[l]! < 1 ? small : large).push(l)
  }
  for (const i of large) prob[i] = 1
  for (const i of small) prob[i] = 1
  return { pix: Uint32Array.from(pix), prob, alias, n }
}

async function loadDensity(): Promise<Uint8Array> {
  const img = new Image()
  img.src = '/data/earth-density.png'
  await img.decode()
  const canvas = document.createElement('canvas')
  canvas.width = DENSITY_W
  canvas.height = DENSITY_H
  const ctx = canvas.getContext('2d')!
  ctx.drawImage(img, 0, 0)
  return ctx.getImageData(0, 0, DENSITY_W, DENSITY_H).data
}

watch(worker, () => replaceHeatmap?.())

onMounted(async () => {
  const el = host.value
  if (!el) return

  try {
    const [{ Viewport }, { pixi, HeatmapLayer }, density] = await Promise.all([
      import('pixi-viewport'),
      loadPixiHeatmap(),
      loadDensity(),
    ])

    const app = new pixi.Application()
    await app.init({
      resizeTo: el,
      background: '#060b14',
      antialias: true,
      autoDensity: true,
      resolution: Math.min(window.devicePixelRatio || 1, 2),
    })
    el.appendChild(app.canvas)

    const viewport = new Viewport({
      screenWidth: el.clientWidth,
      screenHeight: el.clientHeight,
      worldWidth: WORLD_W,
      worldHeight: WORLD_H,
      // non-passive wheel so ctrl-zoom can preventDefault() — see the
      // viewport demo for the full rationale
      passiveWheel: false,
      events: app.renderer.events,
    })
    app.stage.addChild(viewport as never)

    const fitScale = Math.min(el.clientWidth / WORLD_W, el.clientHeight / WORLD_H)
    viewport.setZoom(fitScale)
    viewport.moveCenter(WORLD_W / 2, WORLD_H / 2)

    viewport
      .drag({ mouseButtons: 'middle' }) // touch pan is unaffected (filter is mouse-only)
      .pinch()
      .decelerate()
      .clampZoom({ minScale: fitScale * 0.9, maxScale: fitScale * 40 })
      .wheel({
        keyToPress: ['ControlLeft', 'ControlRight', 'MetaLeft', 'MetaRight'],
        trackpadPinch: true,
      })

    // let ctrlKey wheel events (trackpad pinch) through the keyToPress gate —
    // same patch as the viewport demo
    const wheelPlugin = viewport.plugins.get('wheel') as any
    const originalWheel = wheelPlugin.wheel.bind(wheelPlugin)
    wheelPlugin.wheel = (event: WheelEvent) => {
      if (!event.ctrlKey || wheelPlugin.keyIsPressed) return originalWheel(event)
      wheelPlugin.checkKeyPress = () => true
      try {
        return originalWheel(event)
      } finally {
        wheelPlugin.checkKeyPress = () => wheelPlugin.keyIsPressed
      }
    }

    // night-lights backdrop as a pixi sprite so it zooms with the heat
    const bgTexture = await pixi.Assets.load('/data/earth-bg.webp')
    const bg = new pixi.Sprite(bgTexture)
    bg.width = WORLD_W
    bg.height = WORLD_H
    viewport.addChild(bg as never)

    let workerEnabled = worker.value
    function createHeatmap(): HeatmapLayerLike {
      return new HeatmapLayer({
        width: WORLD_W,
        height: WORLD_H,
        // The radius stays screen-stable through viewport zoom. Four pixels
        // keeps city corridors continuous while preserving individual hubs.
        radius: 4,
        gradient: { 0: '#164e63', 0.4: '#d97706', 0.75: '#fbbf24', 1: '#fefce8' },
        maxIntensity: 'auto',
        minOpacity: 0.05,
        resolution: 'adaptive',
        aggregation: workerEnabled,
        worker: workerEnabled,
      })
    }
    let heatmap = createHeatmap()
    viewport.addChild(heatmap as never)

    const alias = buildAlias(density)
    const rand = mulberry32(0x9e3779b9)
    const cellPoint = new Int32Array(CELL_W * CELL_H).fill(-1)
    const activeData = new Float32Array(CELL_W * CELL_H * 3)
    const weights = new Float64Array(CELL_W * CELL_H)
    const touched = new Int32Array(CELL_W * CELL_H)
    const touchedStamp = new Uint32Array(CELL_W * CELL_H)
    let activeCount = 0
    let ingestGeneration = 0

    let ingested = 0
    let frames = 0

    function ingest(n: number) {
      const t0 = performance.now()
      const { pix, prob, alias: al, n: columns } = alias
      let touchedCount = 0

      ingestGeneration = (ingestGeneration + 1) >>> 0
      if (ingestGeneration === 0) {
        touchedStamp.fill(0)
        ingestGeneration = 1
      }

      for (let k = 0; k < n; k++) {
        const col = (rand() * columns) | 0
        const p = rand() < prob[col]! ? pix[col]! : pix[al[col]!]!
        const px = p & (DENSITY_W - 1)
        const py = p >> 10 // DENSITY_W = 1024
        const cx = (px * CELL_W) >> 10
        const cy = (py * CELL_H) >> 9
        const cell = cy * CELL_W + cx
        if (cellPoint[cell] === -1) {
          const pointIndex = activeCount++
          const offset = pointIndex * 3

          cellPoint[cell] = pointIndex
          activeData[offset] = ((cx + 0.5) / CELL_W) * WORLD_W
          activeData[offset + 1] = ((cy + 0.5) / CELL_H) * WORLD_H
          activeData[offset + 2] = 0
        }
        const pointIndex = cellPoint[cell]!

        weights[pointIndex] += 1
        if (touchedStamp[pointIndex] !== ingestGeneration) {
          touchedStamp[pointIndex] = ingestGeneration
          touched[touchedCount++] = pointIndex
        }
      }
      // The accumulation RT is rgba16float — raw counts (millions in hot
      // cells) overflow half-float's 65504 max into Infinity and vanish.
      // log2 keeps the field in range AND compresses the city/rural dynamic
      // range so both stay visible under the auto max.
      for (let i = 0; i < touchedCount; i++) {
        const pointIndex = touched[i]!

        activeData[pointIndex * 3 + 2] = Math.log2(weights[pointIndex]! + 1)
      }
      ingested += n
      return performance.now() - t0
    }

    let ingestMs = 0
    let updateMs = 0
    let lastLayerSync = 0
    let debugHook: { heatmap: HeatmapLayerLike } | undefined

    replaceHeatmap = () => {
      const previous = heatmap
      workerEnabled = worker.value
      heatmap = createHeatmap()
      if (activeCount > 0) heatmap.setRaw(activeData, activeCount)
      viewport.addChild(heatmap as never)
      viewport.removeChild(previous as never)
      previous.destroy()
      lastLayerSync = performance.now()
      if (debugHook) debugHook.heatmap = heatmap
    }

    app.ticker.add((ticker) => {
      if (running.value && !done.value) {
        const n = Math.min(rate.value, TARGET - ingested)
        ingestMs = ingestMs * 0.9 + ingest(n) * 0.1
        const now = performance.now()
        if (!workerEnabled || now - lastLayerSync >= WORKER_SYNC_MS || ingested >= TARGET) {
          heatmap.setRaw(activeData, activeCount)
          lastLayerSync = now
        }
        if (ingested >= TARGET) done.value = true
      }
      const t0 = performance.now()
      heatmap.update(app.renderer)
      updateMs = updateMs * 0.9 + (performance.now() - t0) * 0.1

      if (++frames % 15 === 0) {
        stats.ingested = ingested
        stats.cells = activeCount
        stats.fps = Math.round(1000 / ticker.deltaMS)
        stats.updateMs = Math.round(updateMs * 100) / 100
        stats.ingestMs = Math.round(ingestMs * 10) / 10
        stats.zoom = Math.round((viewport.scale.x / fitScale) * 10) / 10
      }
    })

    function reset() {
      cellPoint.fill(-1)
      weights.fill(0)
      touchedStamp.fill(0)
      activeCount = 0
      ingestGeneration = 0
      ingested = 0
      done.value = false
      running.value = true
      heatmap.clear()
      lastLayerSync = 0
    }
    resetFn = reset

    const observer = new ResizeObserver(() => {
      viewport.resize(el.clientWidth, el.clientHeight, WORLD_W, WORLD_H)
    })
    observer.observe(el)
    const unbindTickerVisibility = bindTickerVisibility(el, app.ticker)

    // debug/e2e hook
    const hook = {
      app,
      heatmap,
      viewport,
      reset,
      get ingested() {
        return ingested
      },
    }
    debugHook = hook
    ;(window as unknown as { __earth?: unknown }).__earth = hook

    cleanup = () => {
      unbindTickerVisibility()
      app.ticker.stop()
      observer.disconnect()
      replaceHeatmap = undefined
      resetFn = undefined
      delete (window as unknown as { __earth?: unknown }).__earth
      app.destroy({ removeView: true }, { children: true })
    }
  } catch {
    failed.value = true
  }
})

onBeforeUnmount(() => {
  cleanup?.()
})
</script>

<template>
  <div class="overflow-hidden rounded-xl border border-neutral-800 bg-[#060b14]">
    <!-- canvas -->
    <div ref="host" class="relative h-64 touch-none sm:h-[380px]">
      <div
        v-if="failed"
        class="absolute inset-0 flex items-center justify-center"
      >
        <span class="text-sm text-neutral-500">
          Run <code class="font-mono">pnpm build</code> at the repo root to enable the live demo.
        </span>
      </div>
      <div
        class="pointer-events-none absolute left-3 top-3 z-10 rounded-md bg-neutral-950/80 px-2 py-1 font-mono text-[11px] text-neutral-400 backdrop-blur"
      >
        ⌘/Ctrl + scroll to zoom · middle-drag to pan
      </div>
      <span class="pointer-events-none absolute bottom-1 right-2 z-10 text-[10px] text-neutral-500">NASA Black Marble (Suomi NPP VIIRS)</span>
    </div>

    <!-- progress -->
    <div class="h-0.5 w-full bg-neutral-800">
      <div class="h-full bg-amber-400 transition-[width] duration-300" :style="{ width: `${progress}%` }" />
    </div>

    <!-- stats -->
    <div
      class="grid grid-cols-2 items-center gap-x-4 gap-y-1 border-t border-neutral-800 px-4 py-2.5 font-mono text-xs text-neutral-400 sm:flex sm:flex-nowrap"
    >
      <span class="whitespace-nowrap">
        <strong class="font-medium text-neutral-100">{{ formatCount(stats.ingested) }}</strong> / 1.00B
        <span class="sr-only">points</span>
      </span>
      <span><strong class="font-medium text-neutral-100">{{ stats.fps }}</strong> fps</span>
      <span class="whitespace-nowrap"><strong class="font-medium text-neutral-100">{{ stats.updateMs }}</strong> ms update</span>
      <span class="whitespace-nowrap"><strong class="font-medium text-neutral-100">{{ (stats.cells / 1000).toFixed(1) }}k</strong> cells</span>
      <span class="whitespace-nowrap">zoom <strong class="font-medium text-neutral-100">{{ stats.zoom }}×</strong></span>
      <span v-if="done" class="ml-auto hidden whitespace-nowrap font-sans sm:block">target reached — field stays live</span>
      <span v-else class="ml-auto hidden whitespace-nowrap font-sans sm:block">ingest {{ formatCount(rate) }}/frame · {{ stats.ingestMs }} ms</span>
    </div>

    <!-- controls -->
    <div
      class="flex flex-wrap items-center gap-x-6 gap-y-3 border-t border-neutral-800 bg-neutral-900/40 px-4 py-3 text-sm"
    >
      <div class="flex w-full flex-col items-start gap-2 sm:w-auto sm:flex-row sm:items-center sm:gap-3">
        <span class="text-xs font-medium text-neutral-400">Ingest rate</span>
        <div class="grid w-full grid-cols-3 rounded-lg border border-neutral-700 bg-neutral-950 p-0.5 sm:inline-flex sm:w-auto">
          <button
            v-for="r in RATES"
            :key="r"
            type="button"
            class="rounded-md px-2 py-1 text-xs font-medium transition-colors sm:px-3"
            :class="rate === r
              ? 'bg-neutral-100 text-neutral-900'
              : 'text-neutral-400 hover:text-neutral-100'"
            @click="rate = r"
          >
            {{ formatCount(r) }}/frame
          </button>
        </div>
      </div>

      <div class="flex items-center gap-2">
        <button
          type="button"
          class="rounded-lg border border-neutral-700 bg-neutral-950 px-3 py-1 text-xs font-medium text-neutral-300 transition-colors hover:text-neutral-100"
          @click="running = !running"
        >
          {{ running ? 'Pause' : 'Resume' }}
        </button>
        <button
          type="button"
          class="rounded-lg border border-neutral-700 bg-neutral-950 px-3 py-1 text-xs font-medium text-neutral-300 transition-colors hover:text-neutral-100"
          @click="resetFn?.()"
        >
          Reset
        </button>
      </div>

      <label class="flex cursor-pointer items-center gap-2 text-xs font-medium text-neutral-400">
        <input v-model="worker" type="checkbox" class="size-3.5 accent-neutral-100">
        Worker
      </label>
    </div>
  </div>
</template>
