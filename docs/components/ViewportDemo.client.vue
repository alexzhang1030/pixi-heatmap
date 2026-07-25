<script setup lang="ts">
import type { HeatmapLayerLike, HeatmapPoint } from '~/utils/heatmap-contract'

type Backend = 'webgl' | 'webgpu'

const WORLD_WIDTH = 2400
const WORLD_HEIGHT = 1600

const host = ref<HTMLElement | null>(null)
const error = ref('')

const backend = ref<Backend>('webgl')
const stats = reactive({ fps: 0, frameMs: 0, zoom: 1 })

let cleanup: (() => void) | undefined
let rebuildTimer: ReturnType<typeof setTimeout> | undefined
let rebuilding = false
let pendingRebuild = false

function makeWorldPoints(count: number): HeatmapPoint[] {
  // city-like clusters scattered across the world
  const clusters = Array.from({ length: 10 }, () => ({
    cx: 100 + Math.random() * (WORLD_WIDTH - 200),
    cy: 100 + Math.random() * (WORLD_HEIGHT - 200),
    spread: 40 + Math.random() * 140,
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

    const [{ Viewport }, { pixi, HeatmapLayer }] = await Promise.all([
      import('pixi-viewport'),
      loadPixiHeatmap(),
    ])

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

    const viewport = new Viewport({
      screenWidth: el.clientWidth,
      screenHeight: el.clientHeight,
      worldWidth: WORLD_WIDTH,
      worldHeight: WORLD_HEIGHT,
      events: app.renderer.events,
    })
    app.stage.addChild(viewport as never)
    viewport.drag().pinch().wheel().decelerate()
    viewport.fitWorld(true)

    // Zero viewport-specific configuration: the layer tracks its
    // worldTransform, so pan / rotate / zoom just work.
    const heatmap: HeatmapLayerLike = new HeatmapLayer({
      width: WORLD_WIDTH,
      height: WORLD_HEIGHT,
      radius: 35,
      maxIntensity: 'auto',
    })
    heatmap.setPoints(makeWorldPoints(40_000))
    viewport.addChild(heatmap as never)
    // debug/e2e hook
    ;(window as unknown as { __hm?: unknown }).__hm = { app, heatmap, viewport }

    const observer = new ResizeObserver(() => {
      viewport.resize(el.clientWidth, el.clientHeight, WORLD_WIDTH, WORLD_HEIGHT)
    })
    observer.observe(el)

    let emaFps = 0
    let emaMs = 0
    let frames = 0

    app.ticker.add((ticker) => {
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
        stats.zoom = Math.round(viewport.scale.x * 100) / 100
      }
    })

    cleanup = () => {
      observer.disconnect()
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

watch(backend, scheduleRebuild)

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
      <div
        class="pointer-events-none absolute left-3 top-3 rounded-md bg-white/80 px-2 py-1 font-mono text-[11px] text-neutral-500 backdrop-blur dark:bg-neutral-950/80 dark:text-neutral-400"
      >
        drag to pan · scroll to zoom
      </div>
    </div>

    <!-- stats -->
    <div
      class="flex flex-wrap items-center gap-x-6 gap-y-1 border-t border-neutral-200 bg-white px-4 py-2.5 font-mono text-xs text-neutral-500 dark:border-neutral-800 dark:bg-neutral-950 dark:text-neutral-400"
    >
      <span><strong class="font-medium text-neutral-900 dark:text-neutral-100">{{ stats.fps }}</strong> fps</span>
      <span><strong class="font-medium text-neutral-900 dark:text-neutral-100">{{ stats.frameMs }}</strong> ms update</span>
      <span>viewport zoom <strong class="font-medium text-neutral-900 dark:text-neutral-100">{{ stats.zoom }}×</strong></span>
      <span class="ml-auto uppercase">{{ backend }}</span>
    </div>

    <!-- controls -->
    <div
      class="flex items-center gap-3 border-t border-neutral-200 bg-neutral-50 px-4 py-3 text-sm dark:border-neutral-800 dark:bg-neutral-900/60"
    >
      <span class="text-xs font-medium text-neutral-500 dark:text-neutral-400">Backend</span>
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
  </div>
</template>
