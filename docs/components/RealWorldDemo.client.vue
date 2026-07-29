<script setup lang="ts">
import type { HeatmapLayerLike } from '~/utils/heatmap-contract'
import { bindTickerVisibility } from '~/utils/ticker-visibility'

type DatasetId = 'nyc-taxi' | 'gowalla-sf' | 'nyc-poi'

interface DatasetMeta {
  label: string
  source: string
  total: number
  /** [width, height] of the projected data, normalized so the larger is 1. */
  aspect: [number, number]
}

const DATASETS: { id: DatasetId; blurb: string; radius: number }[] = [
  { id: 'nyc-taxi', blurb: 'June 2025 pickups — NYC TLC trip records', radius: 13 },
  { id: 'gowalla-sf', blurb: 'SF Bay Area check-ins — Stanford SNAP Gowalla', radius: 15 },
  { id: 'nyc-poi', blurb: 'Manhattan restaurants & cafes — OpenStreetMap', radius: 14 },
]

const HEATMAP_MIN_ZOOM = 0.5
const HEATMAP_MAX_ZOOM = 2
const ZOOM_PRESETS = [
  { label: '0.35×', value: 0.35 },
  { label: '1×', value: 1 },
  { label: '3×', value: 3 },
] as const

const GRADIENTS: Record<string, Record<number, string>> = {
  Thermal: { 0: '#2b83ba', 0.4: '#abdda4', 0.7: '#fdae61', 1: '#d7191c' },
  Inferno: { 0: '#000004', 0.35: '#57106e', 0.65: '#f98e09', 1: '#fcffa4' },
  Viridis: { 0: '#440154', 0.4: '#31688e', 0.7: '#35b779', 1: '#fde725' },
  Mono: { 0: '#0a0a0a', 1: '#f5f5f5' },
}

const host = ref<HTMLElement | null>(null)
const error = ref('')
const loading = ref(true)
const dataset = ref<DatasetId>('nyc-taxi')
const gradientName = ref<keyof typeof GRADIENTS>('Thermal')
const pointCount = ref(50_000)
const worker = ref(true)
const displayZoom = ref(1)
const effectiveZoom = ref(1)
const stats = reactive({ points: 0, ms: 0, source: '' })

let heatmap: HeatmapLayerLike | undefined
let scene: any
let el: HTMLElement | null = null
let cleanup: (() => void) | undefined
let replaceHeatmap: (() => void) | undefined

interface LoadedDataset {
  meta: DatasetMeta
  /** little-endian f32 triples (nx, ny, value), nx/ny in [0, 1], pre-shuffled */
  data: Float32Array
  projected?: { width: number; height: number; data: Float32Array }
}

const cache = new Map<DatasetId, Promise<LoadedDataset>>()

function loadDataset(id: DatasetId): Promise<LoadedDataset> {
  let pending = cache.get(id)
  if (!pending) {
    pending = (async () => {
      const [meta, buf] = await Promise.all([
        fetch(`/data/${id}.json`).then((r) => r.json()) as Promise<DatasetMeta>,
        fetch(`/data/${id}.bin`).then((r) => r.arrayBuffer()),
      ])
      return { meta, data: new Float32Array(buf) }
    })()
    cache.set(id, pending)
  }
  return pending
}

/** Letterbox rect of the projected data inside a w×h canvas. */
function letterbox(aspect: [number, number], w: number, h: number) {
  const [aw, ah] = aspect
  const scale = Math.min(w / aw, h / ah)
  return { x: (w - aw * scale) / 2, y: (h - ah * scale) / 2, w: aw * scale, h: ah * scale, scale }
}

/** Letterbox-project normalized triples once per canvas size. */
function project(loaded: LoadedDataset, w: number, h: number): Float32Array {
  if (loaded.projected?.width === w && loaded.projected.height === h) {
    return loaded.projected.data
  }

  const { x: ox, y: oy, w: pw, h: ph } = letterbox(loaded.meta.aspect, w, h)
  const points = new Float32Array(loaded.data.length)
  const n = loaded.data.length / 3

  for (let i = 0; i < n; i++) {
    points[i * 3] = ox + loaded.data[i * 3]! * pw
    points[i * 3 + 1] = oy + loaded.data[i * 3 + 1]! * ph
    points[i * 3 + 2] = loaded.data[i * 3 + 2]!
  }

  loaded.projected = { width: w, height: h, data: points }

  return points
}

const currentMeta = ref<DatasetMeta | null>(null)
/** where the data (and its map backdrop) sits inside the host */
const box = ref({ x: 0, y: 0, w: 0, h: 0 })
const colorMode = useColorMode()

const countOptions = computed(() => {
  const total = currentMeta.value?.total ?? 0
  const options = [...new Set([10_000, 50_000, 150_000].map((c) => Math.min(c, total)))]
  return options
})

let datasetRequest = 0

function syncViewTransform() {
  if (!scene || !el) return

  const centerX = el.clientWidth / 2
  const centerY = el.clientHeight / 2

  scene.pivot.set(centerX, centerY)
  scene.position.set(centerX, centerY)
  scene.scale.set(displayZoom.value)
  effectiveZoom.value = Math.min(
    HEATMAP_MAX_ZOOM,
    Math.max(HEATMAP_MIN_ZOOM, displayZoom.value),
  )
}

function setDisplayZoom(value: number) {
  displayZoom.value = value
  syncViewTransform()
}

async function applyDataset() {
  if (!heatmap || !el) return
  const request = ++datasetRequest
  const requestedDataset = dataset.value
  const requestedHeatmap = heatmap
  const requestedElement = el

  loading.value = true
  error.value = ''
  const start = performance.now()
  try {
    const loaded = await loadDataset(requestedDataset)
    if (
      request !== datasetRequest ||
      dataset.value !== requestedDataset ||
      heatmap !== requestedHeatmap ||
      el !== requestedElement
    ) {
      return
    }

    currentMeta.value = loaded.meta
    const rect = letterbox(
      loaded.meta.aspect,
      requestedElement.clientWidth,
      requestedElement.clientHeight,
    )
    box.value = { x: rect.x, y: rect.y, w: rect.w, h: rect.h }
    const availableCounts = [
      ...new Set(
        [10_000, 50_000, 150_000].map((count) =>
          Math.min(count, loaded.meta.total),
        ),
      ),
    ]
    const appliedCount = availableCounts.includes(pointCount.value)
      ? pointCount.value
      : (availableCounts.at(-1) ?? loaded.meta.total)

    if (appliedCount !== pointCount.value) {
      pointCount.value = appliedCount
    }

    const points = project(
      loaded,
      requestedElement.clientWidth,
      requestedElement.clientHeight,
    )
    const count = Math.min(appliedCount, points.length / 3)

    requestedHeatmap.setRaw(points, count)
    stats.points = count
    stats.ms = Math.round((performance.now() - start) * 10) / 10
    stats.source = loaded.meta.source
  } catch (e) {
    if (request === datasetRequest) {
      error.value = e instanceof Error ? e.message : String(e)
    }
  } finally {
    if (request === datasetRequest) loading.value = false
  }
}

watch(dataset, async () => {
  const def = DATASETS.find((d) => d.id === dataset.value)
  if (def) heatmap?.setRadius(def.radius)
  await applyDataset()
})

watch(pointCount, applyDataset)

watch(gradientName, (name) => {
  heatmap?.setGradient(GRADIENTS[name])
})

watch(worker, () => replaceHeatmap?.())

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
    app.canvas.style.position = 'absolute'
    app.canvas.style.inset = '0'
    app.canvas.style.zIndex = '10'

    scene = new pixi.Container()
    app.stage.addChild(scene)
    syncViewTransform()

    function publishDebugHandle() {
      ;(window as unknown as { __rw?: unknown }).__rw = {
        app,
        heatmap,
        scene,
        setDisplayZoom,
        zoomBounds: {
          min: HEATMAP_MIN_ZOOM,
          max: HEATMAP_MAX_ZOOM,
        },
      }
    }

    function mountHeatmap() {
      const previous = heatmap
      heatmap = new HeatmapLayer({
        width: el!.clientWidth,
        height: el!.clientHeight,
        radius: DATASETS.find((entry) => entry.id === dataset.value)?.radius ?? DATASETS[0]!.radius,
        gradient: GRADIENTS[gradientName.value],
        maxIntensity: 'auto',
        minOpacity: 0.08,
        minZoom: HEATMAP_MIN_ZOOM,
        maxZoom: HEATMAP_MAX_ZOOM,
        resolution: 'adaptive',
        worker: worker.value,
      })
      scene.addChild(heatmap as never)
      if (previous) {
        scene.removeChild(previous as never)
        previous.destroy()
      }
      publishDebugHandle()
    }

    mountHeatmap()
    replaceHeatmap = () => {
      mountHeatmap()
      void applyDataset()
    }
    await applyDataset()

    let resizeFrame = 0
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(resizeFrame)
      resizeFrame = requestAnimationFrame(() => {
        heatmap?.resize(el!.clientWidth, el!.clientHeight)
        syncViewTransform()
        void applyDataset()
      })
    })
    observer.observe(el)

    app.ticker.add(() => {
      heatmap?.update(app.renderer)
      if (heatmap) effectiveZoom.value = heatmap.zoom
    })
    const unbindTickerVisibility = bindTickerVisibility(el, app.ticker)

    cleanup = () => {
      datasetRequest++
      cancelAnimationFrame(resizeFrame)
      unbindTickerVisibility()
      app.ticker.stop()
      observer.disconnect()
      replaceHeatmap = undefined
      heatmap = undefined
      scene = undefined
      delete (window as unknown as { __rw?: unknown }).__rw
      // NOTE: do not pass `true` here — that releases pixi's global resource
      // pools and crashes the other live pixi apps on the page.
      app.destroy({ removeView: true }, { children: true })
    }
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
    loading.value = false
  }
})

onBeforeUnmount(() => {
  cleanup?.()
})
</script>

<template>
  <div class="overflow-hidden rounded-xl border border-neutral-200 dark:border-neutral-800">
    <!-- canvas -->
    <div ref="host" class="relative h-72 touch-none overflow-hidden bg-neutral-50 dark:bg-neutral-900 sm:h-96">
      <div
        data-realworld-backdrop
        class="pointer-events-none absolute inset-0 z-0"
        :style="{ transform: `scale(${displayZoom})`, transformOrigin: '50% 50%' }"
      >
        <img
          v-if="currentMeta && !error"
          :src="`/data/${dataset}-bg-${colorMode.value === 'dark' ? 'dark' : 'light'}.webp`"
          alt=""
          class="absolute select-none"
          :style="{ left: `${box.x}px`, top: `${box.y}px`, width: `${box.w}px`, height: `${box.h}px` }"
        >
      </div>
      <span
        v-if="currentMeta && !error"
        class="pointer-events-none absolute bottom-1 right-2 z-20 text-[10px] text-neutral-400 dark:text-neutral-500"
      >© OpenStreetMap contributors © CARTO</span>
      <div
        v-if="loading && !error"
        class="pointer-events-none absolute inset-0 z-20 flex items-center justify-center text-sm text-neutral-400 dark:text-neutral-500"
      >
        loading dataset…
      </div>
      <div
        v-if="error"
        class="absolute inset-0 z-20 flex items-center justify-center p-6 text-center text-sm text-neutral-500 dark:text-neutral-400"
      >
        {{ error }}
      </div>
    </div>

    <!-- stats -->
    <div
      class="flex flex-wrap items-center gap-x-6 gap-y-1 border-t border-neutral-200 bg-white px-4 py-2.5 font-mono text-xs text-neutral-500 dark:border-neutral-800 dark:bg-neutral-950 dark:text-neutral-400"
    >
      <span><strong class="font-medium text-neutral-900 dark:text-neutral-100">{{ (stats.points / 1000).toFixed(1) }}k</strong> points</span>
      <span><strong class="font-medium text-neutral-900 dark:text-neutral-100">{{ stats.ms }}</strong> ms load</span>
      <span data-realworld-zoom-readout>
        <strong class="font-medium text-neutral-900 dark:text-neutral-100">{{ displayZoom.toFixed(2) }}×</strong> view ·
        <strong class="font-medium text-neutral-900 dark:text-neutral-100">{{ effectiveZoom.toFixed(2) }}×</strong> kernel
      </span>
      <span class="ml-auto hidden font-sans sm:inline">{{ stats.source }}</span>
    </div>

    <!-- controls -->
    <div
      class="flex flex-wrap items-center gap-x-6 gap-y-3 border-t border-neutral-200 bg-neutral-50 px-4 py-3 text-sm dark:border-neutral-800 dark:bg-neutral-900/60"
    >
      <div class="flex items-center gap-3">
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
            {{ d.id === 'nyc-taxi' ? 'NYC taxi' : d.id === 'gowalla-sf' ? 'Gowalla SF' : 'NYC POI' }}
          </button>
        </div>
      </div>

      <div v-if="countOptions.length > 1" class="flex items-center gap-3">
        <span class="text-xs font-medium text-neutral-500 dark:text-neutral-400">Points</span>
        <div class="inline-flex rounded-lg border border-neutral-200 bg-white p-0.5 dark:border-neutral-700 dark:bg-neutral-950">
          <button
            v-for="c in countOptions"
            :key="c"
            type="button"
            class="rounded-md px-3 py-1 text-xs font-medium transition-colors"
            :class="pointCount === c
              ? 'bg-neutral-900 text-white dark:bg-neutral-100 dark:text-neutral-900'
              : 'text-neutral-500 hover:text-neutral-900 dark:text-neutral-400 dark:hover:text-neutral-100'"
            @click="pointCount = c"
          >
            {{ (c / 1000).toFixed(0) }}k
          </button>
        </div>
      </div>

      <div class="flex items-center gap-3">
        <span class="text-xs font-medium text-neutral-500 dark:text-neutral-400">Zoom</span>
        <div class="inline-flex rounded-lg border border-neutral-200 bg-white p-0.5 dark:border-neutral-700 dark:bg-neutral-950">
          <button
            v-for="preset in ZOOM_PRESETS"
            :key="preset.value"
            type="button"
            data-realworld-zoom
            :data-value="preset.value"
            class="rounded-md px-3 py-1 text-xs font-medium transition-colors"
            :class="displayZoom === preset.value
              ? 'bg-neutral-900 text-white dark:bg-neutral-100 dark:text-neutral-900'
              : 'text-neutral-500 hover:text-neutral-900 dark:text-neutral-400 dark:hover:text-neutral-100'"
            @click="setDisplayZoom(preset.value)"
          >
            {{ preset.label }}
          </button>
        </div>
      </div>

      <div class="flex items-center gap-3">
        <span class="text-xs font-medium text-neutral-500 dark:text-neutral-400">Theme</span>
        <div class="inline-flex rounded-lg border border-neutral-200 bg-white p-0.5 dark:border-neutral-700 dark:bg-neutral-950">
          <button
            v-for="(_, name) in GRADIENTS"
            :key="name"
            type="button"
            class="rounded-md px-3 py-1 text-xs font-medium transition-colors"
            :class="gradientName === name
              ? 'bg-neutral-900 text-white dark:bg-neutral-100 dark:text-neutral-900'
              : 'text-neutral-500 hover:text-neutral-900 dark:text-neutral-400 dark:hover:text-neutral-100'"
            @click="gradientName = name"
          >
            {{ name }}
          </button>
        </div>
      </div>

      <label class="flex cursor-pointer items-center gap-2 text-xs font-medium text-neutral-500 dark:text-neutral-400">
        <input v-model="worker" type="checkbox" class="size-3.5 accent-neutral-900 dark:accent-neutral-100">
        Worker
      </label>
    </div>
  </div>
</template>
