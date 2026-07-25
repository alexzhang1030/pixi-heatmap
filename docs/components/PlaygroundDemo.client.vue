<script setup lang="ts">
import type { HeatmapLayerLike, HeatmapPoint } from '~/utils/heatmap-contract'

type Backend = 'webgl' | 'webgpu'
type Mode = 'static' | 'trail'

const GRADIENTS: Record<string, Record<number, string>> = {
  Thermal: { 0: '#2b83ba', 0.4: '#abdda4', 0.7: '#fdae61', 1: '#d7191c' },
  Inferno: { 0: '#000004', 0.35: '#57106e', 0.65: '#f98e09', 1: '#fcffa4' },
  Viridis: { 0: '#440154', 0.4: '#31688e', 0.7: '#35b779', 1: '#fde725' },
  Mono: { 0: '#0a0a0a', 1: '#f5f5f5' },
}

const host = ref<HTMLElement | null>(null)
const error = ref('')

const backend = ref<Backend>('webgl')
const mode = ref<Mode>('static')
const worker = ref(true)
const aggregation = ref(true)
const adaptiveResolution = ref(true)
const radius = ref(35)
const gradientName = ref<keyof typeof GRADIENTS>('Thermal')

// log-scale slider: 0..100 → 1k..500k
const slider = ref(50)
const pointCount = computed(() => {
  const t = slider.value / 100
  return Math.round(10 ** (3 + t * (Math.log10(500_000) - 3)))
})

const stats = reactive({ fps: 0, frameMs: 0, resolution: '—' })

let cleanup: (() => void) | undefined
let rebuildTimer: ReturnType<typeof setTimeout> | undefined
let rebuilding = false
let pendingRebuild = false

function formatCount(n: number) {
  return n >= 1000 ? `${Math.round(n / 100) / 10}k` : String(n)
}

function makeStaticPoints(count: number, width: number, height: number): HeatmapPoint[] {
  // a few gaussian clusters so the map actually looks like a heatmap
  const clusters = Array.from({ length: 6 }, () => ({
    cx: Math.random() * width,
    cy: Math.random() * height,
    spread: 40 + Math.random() * 120,
  }))
  const points: HeatmapPoint[] = []
  for (let i = 0; i < count; i++) {
    const c = clusters[i % clusters.length]!
    points.push({
      x: c.cx + (Math.random() + Math.random() - 1) * c.spread,
      y: c.cy + (Math.random() + Math.random() - 1) * c.spread,
      value: 0.4 + Math.random() * 0.6,
    })
  }
  return points
}

async function rebuild() {
  if (rebuilding) {
    pendingRebuild = true
    return
  }
  rebuilding = true
  error.value = ''
  cleanup?.()
  cleanup = undefined

  const el = host.value
  try {
    if (!el) return
    el.innerHTML = ''

    const { pixi, HeatmapLayer } = await loadPixiHeatmap()

    const app = new pixi.Application()
    await app.init({
      preference: backend.value,
      resizeTo: el,
      backgroundAlpha: 0,
      antialias: true,
      autoDensity: true,
      resolution: Math.min(window.devicePixelRatio || 1, 2),
    })
    el.appendChild(app.canvas)

    const isTrail = mode.value === 'trail'
    const heatmap: HeatmapLayerLike = new HeatmapLayer({
      width: el.clientWidth,
      height: el.clientHeight,
      radius: radius.value,
      gradient: GRADIENTS[gradientName.value],
      maxIntensity: 'auto',
      resolution: adaptiveResolution.value ? 'adaptive' : 1,
      aggregation: aggregation.value,
      worker: worker.value,
      decay: isTrail ? 0.02 : 0,
    })
    app.stage.addChild(heatmap as never)
    // debug/e2e hook
    ;(window as unknown as { __hm?: unknown }).__hm = { app, heatmap }

    if (!isTrail) {
      heatmap.setPoints(makeStaticPoints(pointCount.value, el.clientWidth, el.clientHeight))
    }

    const trail: HeatmapPoint[] = []
    const onPointerMove = (event: PointerEvent) => {
      if (!isTrail) return
      const rect = el.getBoundingClientRect()
      heatmap.addPoint({
        x: event.clientX - rect.left,
        y: event.clientY - rect.top,
        value: 1,
      })
    }
    el.addEventListener('pointermove', onPointerMove)

    const observer = new ResizeObserver(() => {
      heatmap.resize(el.clientWidth, el.clientHeight)
      if (!isTrail) {
        heatmap.setPoints(makeStaticPoints(pointCount.value, el.clientWidth, el.clientHeight))
      }
    })
    observer.observe(el)

    let emaFps = 0
    let emaMs = 0
    let frames = 0
    let time = 0
    const trailPerFrame = Math.max(1, Math.round(pointCount.value / 60_000))

    app.ticker.add((ticker) => {
      time += ticker.deltaMS

      if (isTrail) {
        // keep heat flowing even without a pointer: small lissajous emitter
        for (let i = 0; i < trailPerFrame; i++) {
          const t = time / 1000 + i * 0.05
          trail.push({
            x: el.clientWidth * (0.5 + 0.42 * Math.sin(t * 1.7)),
            y: el.clientHeight * (0.5 + 0.42 * Math.sin(t * 2.3)),
            value: 1,
          })
        }
        for (const p of trail.splice(0)) heatmap.addPoint(p)
      } else {
        // subtle zoom animation keeps the pipeline dirty so the benchmark
        // measures the full accumulate → gradient → blend path each frame
        heatmap.setZoom(1 + 0.12 * Math.sin(time / 1400))
      }

      const start = performance.now()
      heatmap.update(app.renderer)
      const ms = performance.now() - start

      const fps = 1000 / Math.max(ticker.deltaMS, 0.01)
      emaFps = emaFps === 0 ? fps : emaFps * 0.9 + fps * 0.1
      emaMs = emaMs === 0 ? ms : emaMs * 0.9 + ms * 0.1

      frames++
      if (frames % 15 === 0) {
        stats.fps = Math.round(emaFps)
        stats.frameMs = Math.round(emaMs * 100) / 100
        const res = heatmap.currentResolution
        stats.resolution = res != null ? `${Math.round(res * 100)}%` : adaptiveResolution.value ? 'adaptive' : '100%'
      }
    })

    cleanup = () => {
      observer.disconnect()
      el.removeEventListener('pointermove', onPointerMove)
      // NOTE: do not pass `true` here — that releases pixi's global resource
      // pools (shared batch pool etc.) and crashes any other live pixi app on
      // the page (the hero demo) with "Cannot read properties of null".
      app.destroy({ removeView: true }, { children: true })
    }
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    rebuilding = false
    if (pendingRebuild) {
      pendingRebuild = false
      void rebuild()
    }
  }
}

function scheduleRebuild() {
  clearTimeout(rebuildTimer)
  rebuildTimer = setTimeout(() => void rebuild(), 200)
}

watch([backend, mode, worker, aggregation, adaptiveResolution, radius, gradientName, pointCount], scheduleRebuild)

onMounted(() => void rebuild())

onBeforeUnmount(() => {
  clearTimeout(rebuildTimer)
  cleanup?.()
})
</script>

<template>
  <div class="overflow-hidden rounded-xl border border-neutral-200 dark:border-neutral-800">
    <!-- canvas -->
    <div ref="host" class="relative h-72 touch-none bg-neutral-50 dark:bg-neutral-900 sm:h-96">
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
      <span><strong class="font-medium text-neutral-900 dark:text-neutral-100">{{ stats.fps }}</strong> fps</span>
      <span><strong class="font-medium text-neutral-900 dark:text-neutral-100">{{ stats.frameMs }}</strong> ms update</span>
      <span><strong class="font-medium text-neutral-900 dark:text-neutral-100">{{ formatCount(pointCount) }}</strong> points</span>
      <span>accumulation <strong class="font-medium text-neutral-900 dark:text-neutral-100">{{ stats.resolution }}</strong></span>
      <span class="ml-auto uppercase">{{ backend }}</span>
    </div>

    <!-- controls -->
    <div
      class="grid gap-4 border-t border-neutral-200 bg-neutral-50 p-4 text-sm dark:border-neutral-800 dark:bg-neutral-900/60 sm:grid-cols-2"
    >
      <div class="space-y-3">
        <div>
          <span class="mb-1.5 block text-xs font-medium text-neutral-500 dark:text-neutral-400">Backend</span>
          <div class="inline-flex rounded-lg border border-neutral-200 bg-white p-0.5 dark:border-neutral-700 dark:bg-neutral-950">
            <button
              v-for="b in (['webgl', 'webgpu'] as Backend[])"
              :key="b"
              type="button"
              class="rounded-md px-3 py-1 text-xs font-medium uppercase transition-colors"
              :class="backend === b
                ? 'bg-neutral-900 text-white dark:bg-neutral-100 dark:text-neutral-900'
                : 'text-neutral-500 hover:text-neutral-900 dark:text-neutral-400 dark:hover:text-neutral-100'"
              @click="backend = b"
            >
              {{ b }}
            </button>
          </div>
        </div>

        <div>
          <span class="mb-1.5 block text-xs font-medium text-neutral-500 dark:text-neutral-400">Mode</span>
          <div class="inline-flex rounded-lg border border-neutral-200 bg-white p-0.5 dark:border-neutral-700 dark:bg-neutral-950">
            <button
              v-for="m in (['static', 'trail'] as Mode[])"
              :key="m"
              type="button"
              class="rounded-md px-3 py-1 text-xs font-medium transition-colors"
              :class="mode === m
                ? 'bg-neutral-900 text-white dark:bg-neutral-100 dark:text-neutral-900'
                : 'text-neutral-500 hover:text-neutral-900 dark:text-neutral-400 dark:hover:text-neutral-100'"
              @click="mode = m"
            >
              {{ m === 'static' ? 'Static dataset' : 'Mouse trail' }}
            </button>
          </div>
        </div>

        <div class="flex flex-wrap gap-x-5 gap-y-2 pt-1">
          <label class="flex cursor-pointer items-center gap-2 text-xs text-neutral-600 dark:text-neutral-300">
            <input v-model="worker" type="checkbox" class="size-3.5 accent-neutral-900 dark:accent-neutral-100" />
            worker
          </label>
          <label class="flex cursor-pointer items-center gap-2 text-xs text-neutral-600 dark:text-neutral-300">
            <input v-model="aggregation" type="checkbox" class="size-3.5 accent-neutral-900 dark:accent-neutral-100" />
            aggregation
          </label>
          <label class="flex cursor-pointer items-center gap-2 text-xs text-neutral-600 dark:text-neutral-300">
            <input v-model="adaptiveResolution" type="checkbox" class="size-3.5 accent-neutral-900 dark:accent-neutral-100" />
            adaptive resolution
          </label>
        </div>
      </div>

      <div class="space-y-3">
        <div>
          <span class="mb-1.5 flex justify-between text-xs font-medium text-neutral-500 dark:text-neutral-400">
            <span>Points</span>
            <span class="font-mono">{{ formatCount(pointCount) }}</span>
          </span>
          <input v-model.number="slider" type="range" min="0" max="100" class="w-full accent-neutral-900 dark:accent-neutral-100" />
        </div>

        <div>
          <span class="mb-1.5 flex justify-between text-xs font-medium text-neutral-500 dark:text-neutral-400">
            <span>Radius</span>
            <span class="font-mono">{{ radius }}px</span>
          </span>
          <input v-model.number="radius" type="range" min="5" max="100" class="w-full accent-neutral-900 dark:accent-neutral-100" />
        </div>

        <div>
          <span class="mb-1.5 block text-xs font-medium text-neutral-500 dark:text-neutral-400">Gradient</span>
          <div class="flex flex-wrap gap-1.5">
            <button
              v-for="(_, name) in GRADIENTS"
              :key="name"
              type="button"
              class="rounded-md border px-2.5 py-1 text-xs font-medium transition-colors"
              :class="gradientName === name
                ? 'border-neutral-900 text-neutral-900 dark:border-neutral-100 dark:text-neutral-100'
                : 'border-neutral-200 text-neutral-500 hover:border-neutral-400 dark:border-neutral-700 dark:text-neutral-400 dark:hover:border-neutral-500'"
              @click="gradientName = name"
            >
              {{ name }}
            </button>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>
