<script setup lang="ts">
import type { HeatmapLayerLike, HeatmapPoint } from '~/utils/heatmap-contract'

type Dataset = 'earthquakes' | 'taxi' | 'clicks'

const DATASETS: { id: Dataset; label: string; blurb: string }[] = [
  { id: 'earthquakes', label: 'Earthquakes', blurb: 'seismic events along fault lines, weighted by magnitude' },
  { id: 'taxi', label: 'Taxi pickups', blurb: 'GPS pickup density across a city grid' },
  { id: 'clicks', label: 'Page clicks', blurb: 'click analytics over a product page layout' },
]

const host = ref<HTMLElement | null>(null)
const error = ref('')
const dataset = ref<Dataset>('earthquakes')
const stats = reactive({ points: 0, frameMs: 0 })

let heatmap: HeatmapLayerLike | undefined
let el: HTMLElement | null = null
let cleanup: (() => void) | undefined

// deterministic RNG so every visitor sees the same datasets
function rng(seed: number) {
  let a = seed >>> 0
  return () => {
    a |= 0
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function earthquakes(w: number, h: number): HeatmapPoint[] {
  const rand = rng(7)
  const pts: HeatmapPoint[] = []
  // two faults: a winding one and a straighter diagonal
  for (let i = 0; i < 42_000; i++) {
    const x = rand() * w
    const baseY = rand() < 0.65
      ? h * 0.35 + Math.sin(x / 140) * h * 0.14
      : h * 0.82 - x * 0.14
    const mag = rand()
    pts.push({ x, y: baseY + (rand() + rand() - 1) * h * 0.05, value: 0.2 + mag * mag * 0.8 })
  }
  // aftershock clusters
  for (let c = 0; c < 5; c++) {
    const cx = rand() * w
    const cy = rand() * h
    for (let i = 0; i < 1600; i++) {
      pts.push({ x: cx + (rand() + rand() - 1) * 42, y: cy + (rand() + rand() - 1) * 42, value: 0.5 + rand() * 0.5 })
    }
  }
  return pts
}

function taxi(w: number, h: number): HeatmapPoint[] {
  const rand = rng(42)
  const pts: HeatmapPoint[] = []
  const cols = 10
  const rows = 7
  for (let i = 0; i < 48_000; i++) {
    const gx = Math.floor(rand() * cols)
    const gy = Math.floor(rand() * rows)
    pts.push({
      x: ((gx + 0.5) / cols) * w + (rand() + rand() - 1) * (w / cols) * 0.32,
      y: ((gy + 0.5) / rows) * h + (rand() + rand() - 1) * (h / rows) * 0.32,
      value: 0.3 + rand() * 0.4,
    })
  }
  // downtown / airport hotspots
  for (const [hx, hy, n] of [[0.3, 0.42, 7000], [0.72, 0.6, 5500], [0.86, 0.2, 3500]] as const) {
    for (let i = 0; i < n; i++) {
      pts.push({ x: hx * w + (rand() + rand() - 1) * 52, y: hy * h + (rand() + rand() - 1) * 52, value: 0.8 + rand() * 0.2 })
    }
  }
  return pts
}

function clicks(w: number, h: number): HeatmapPoint[] {
  const rand = rng(5)
  const pts: HeatmapPoint[] = []
  const spread = (n: number, cx: number, cy: number, sx: number, sy: number, v: number) => {
    for (let i = 0; i < n; i++) {
      pts.push({ x: cx + (rand() + rand() - 1) * sx, y: cy + (rand() + rand() - 1) * sy, value: v * (0.6 + rand() * 0.4) })
    }
  }
  spread(30_000, w / 2, h * 0.09, w * 0.42, 9, 0.9) // nav bar
  spread(20_000, w * 0.11, h * 0.5, 26, h * 0.36, 0.8) // sidebar
  spread(24_000, w * 0.55, h * 0.32, w * 0.15, h * 0.11, 0.8) // hero image
  spread(8000, w * 0.45, h * 0.55, w * 0.12, 12, 0.7) // search input
  spread(8000, w * 0.84, h * 0.55, 42, 18, 1) // CTA button
  spread(10_000, w * 0.5, h * 0.945, w * 0.3, 8, 0.6) // footer links
  return pts
}

const GENERATORS: Record<Dataset, (w: number, h: number) => HeatmapPoint[]> = {
  earthquakes,
  taxi,
  clicks,
}

function applyDataset() {
  if (!heatmap || !el) return
  const points = GENERATORS[dataset.value](el.clientWidth, el.clientHeight)
  const start = performance.now()
  heatmap.setPoints(points)
  stats.points = points.length
  stats.frameMs = Math.round((performance.now() - start) * 10) / 10
}

watch(dataset, applyDataset)

onMounted(async () => {
  el = host.value
  if (!el) return

  try {
    const { pixi, HeatmapLayer } = await loadPixiHeatmap()

    const app = new pixi.Application()
    await app.init({
      resizeTo: el,
      backgroundAlpha: 0,
      antialias: true,
      autoDensity: true,
      resolution: Math.min(window.devicePixelRatio || 1, 2),
    })
    el.appendChild(app.canvas)
    // the fake-page skeleton overlay is absolutely positioned and would
    // otherwise paint over the static canvas regardless of DOM order
    app.canvas.style.position = 'relative'

    heatmap = new HeatmapLayer({
      width: el.clientWidth,
      height: el.clientHeight,
      radius: 18,
      maxIntensity: 'auto',
      resolution: 'adaptive',
    })
    app.stage.addChild(heatmap as never)
    // debug/e2e hook
    ;(window as unknown as { __rw?: unknown }).__rw = { app, heatmap }

    applyDataset()

    const observer = new ResizeObserver(() => {
      heatmap?.resize(el!.clientWidth, el!.clientHeight)
      applyDataset()
    })
    observer.observe(el)

    app.ticker.add(() => {
      heatmap?.update(app.renderer)
    })

    cleanup = () => {
      observer.disconnect()
      // NOTE: do not pass `true` here — that releases pixi's global resource
      // pools and crashes the other live pixi apps on the page.
      app.destroy({ removeView: true }, { children: true })
    }
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  }
})

onBeforeUnmount(() => {
  cleanup?.()
})
</script>

<template>
  <div class="overflow-hidden rounded-xl border border-neutral-200 dark:border-neutral-800">
    <!-- canvas (+ fake page skeleton for the clicks dataset) -->
    <div ref="host" class="relative h-72 touch-none bg-neutral-50 dark:bg-neutral-900 sm:h-96">
      <div v-show="dataset === 'clicks'" class="pointer-events-none absolute inset-0 p-[4%]">
        <div class="flex h-full flex-col gap-[3%]">
          <div class="h-[9%] rounded-md bg-neutral-200/70 dark:bg-neutral-800" />
          <div class="flex min-h-0 flex-1 gap-[3%]">
            <div class="w-[18%] rounded-md bg-neutral-200/70 dark:bg-neutral-800" />
            <div class="flex flex-1 flex-col gap-[4%]">
              <div class="h-[46%] rounded-md bg-neutral-200/70 dark:bg-neutral-800" />
              <div class="flex items-center gap-[4%]">
                <div class="h-8 flex-1 rounded-md bg-neutral-200/70 dark:bg-neutral-800" />
                <div class="h-8 w-[26%] rounded-md bg-neutral-300 dark:bg-neutral-700" />
              </div>
            </div>
          </div>
          <div class="h-[8%] rounded-md bg-neutral-200/70 dark:bg-neutral-800" />
        </div>
      </div>
      <div
        v-if="error"
        class="absolute inset-0 flex items-center justify-center p-6 text-center text-sm text-neutral-500 dark:text-neutral-400"
      >
        {{ error }}
      </div>
    </div>

    <!-- stats -->
    <div
      class="flex flex-wrap items-center gap-x-6 gap-y-1 border-t border-neutral-200 bg-white px-4 py-2.5 font-mono text-xs text-neutral-500 dark:border-neutral-800 dark:bg-neutral-950 dark:text-neutral-400"
    >
      <span><strong class="font-medium text-neutral-900 dark:text-neutral-100">{{ (stats.points / 1000).toFixed(1) }}k</strong> points</span>
      <span><strong class="font-medium text-neutral-900 dark:text-neutral-100">{{ stats.frameMs }}</strong> ms setPoints</span>
      <span class="ml-auto hidden font-sans sm:inline">{{ DATASETS.find((d) => d.id === dataset)?.blurb }}</span>
    </div>

    <!-- dataset tabs -->
    <div
      class="flex items-center gap-3 border-t border-neutral-200 bg-neutral-50 px-4 py-3 text-sm dark:border-neutral-800 dark:bg-neutral-900/60"
    >
      <span class="text-xs font-medium text-neutral-500 dark:text-neutral-400">Dataset</span>
      <div class="inline-flex rounded-lg border border-neutral-200 bg-white p-0.5 dark:border-neutral-700 dark:bg-neutral-950">
        <button
          v-for="d in DATASETS"
          :key="d.id"
          type="button"
          class="rounded-md px-3 py-1 text-xs font-medium transition-colors"
          :class="dataset === d.id
            ? 'bg-neutral-900 text-white dark:bg-neutral-100 dark:text-neutral-900'
            : 'text-neutral-500 hover:text-neutral-900 dark:text-neutral-400 dark:hover:text-neutral-100'"
          @click="dataset = d.id"
        >
          {{ d.label }}
        </button>
      </div>
    </div>
  </div>
</template>
