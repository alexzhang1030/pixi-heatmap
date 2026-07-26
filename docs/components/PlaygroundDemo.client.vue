<script setup lang="ts">
import type { HeatmapLayerLike } from '~/utils/heatmap-contract'
import { bindTickerVisibility } from '~/utils/ticker-visibility'

type Backend = 'webgl' | 'webgpu'
type Mode = 'static' | 'trail'
type GradientName = keyof typeof GRADIENTS

const WORLD_WIDTH = 1600
const WORLD_HEIGHT = 1000
const MIN_POINTS = 1000
const MAX_POINTS = 150_000
const ROTATION_STEP = Math.PI / 12

const GRADIENTS = {
  Thermal: { 0: '#2b83ba', 0.4: '#abdda4', 0.7: '#fdae61', 1: '#d7191c' },
  Inferno: { 0: '#000004', 0.35: '#57106e', 0.65: '#f98e09', 1: '#fcffa4' },
  Viridis: { 0: '#440154', 0.4: '#31688e', 0.7: '#35b779', 1: '#fde725' },
  Mono: { 0: '#0a0a0a', 1: '#f5f5f5' },
} satisfies Record<string, Record<number, string>>

interface DatasetMeta {
  aspect: [number, number]
}

interface PlaygroundHandle {
  app: unknown
  heatmap: HeatmapLayerLike
  world: unknown
  reset: () => void
  rotate: (delta: number) => void
  zoom: (factor: number) => void
  setPointCount: (count: number) => void
}

const host = ref<HTMLElement | null>(null)
const canvasHost = ref<HTMLElement | null>(null)
const error = ref('')

const backend = ref<Backend>('webgl')
const mode = ref<Mode>('static')
const worker = ref(true)
const aggregation = ref(true)
const adaptiveResolution = ref(true)
const radius = ref(35)
const gradientName = ref<GradientName>('Thermal')

// Log-scale slider: 0..100 → 1k..150k.
const slider = ref(50)
const pointCount = computed(() => {
  const t = slider.value / 100
  return Math.round(10 ** (Math.log10(MIN_POINTS) + t * (Math.log10(MAX_POINTS) - Math.log10(MIN_POINTS))))
})

const stats = reactive({ fps: 0, frameMs: 0, resolution: '—' })
const view = reactive({ zoom: 1, rotation: 0, panning: false })

let staticPointsPromise: Promise<Float32Array> | undefined
let playgroundHandle: PlaygroundHandle | undefined
let cleanup: (() => void) | undefined
let rebuildTimer: ReturnType<typeof setTimeout> | undefined
let rebuilding = false
let pendingRebuild = false

function formatCount(n: number) {
  return n >= 1000 ? `${Math.round(n / 100) / 10}k` : String(n)
}

function loadStaticPoints() {
  staticPointsPromise ??= Promise.all([
    fetch('/data/nyc-taxi.bin').then((response) => response.arrayBuffer()),
    fetch('/data/nyc-taxi.json').then((response) => response.json() as Promise<DatasetMeta>),
  ]).then(([buffer, meta]) => {
    const raw = new Float32Array(buffer)
    const [aspectWidth, aspectHeight] = meta.aspect
    const scale = Math.min(WORLD_WIDTH / aspectWidth, WORLD_HEIGHT / aspectHeight)
    const offsetX = (WORLD_WIDTH - aspectWidth * scale) / 2
    const offsetY = (WORLD_HEIGHT - aspectHeight * scale) / 2
    const points = new Float32Array(raw.length)

    for (let i = 0; i < raw.length; i += 3) {
      points[i] = offsetX + raw[i]! * aspectWidth * scale
      points[i + 1] = offsetY + raw[i + 1]! * aspectHeight * scale
      points[i + 2] = raw[i + 2]!
    }
    return points
  })
  return staticPointsPromise
}

function rotateView(delta: number) {
  playgroundHandle?.rotate(delta)
}

function resetView() {
  playgroundHandle?.reset()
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
  playgroundHandle = undefined

  const frame = host.value
  const el = canvasHost.value
  const options = {
    backend: backend.value,
    mode: mode.value,
    worker: worker.value,
    aggregation: aggregation.value,
    adaptiveResolution: adaptiveResolution.value,
  }

  try {
    if (!frame || !el) return
    el.innerHTML = ''

    const isTrail = options.mode === 'trail'
    const [{ pixi, HeatmapLayer }, staticPoints] = await Promise.all([
      loadPixiHeatmap(),
      isTrail ? Promise.resolve(new Float32Array(0)) : loadStaticPoints(),
    ])

    const app = new pixi.Application()
    await app.init({
      preference: options.backend,
      resizeTo: el,
      backgroundAlpha: 0,
      antialias: true,
      autoDensity: true,
      resolution: Math.min(window.devicePixelRatio || 1, 2),
    })
    el.appendChild(app.canvas)

    const world = new pixi.Container()
    app.stage.addChild(world)

    const heatmap: HeatmapLayerLike = new HeatmapLayer({
      width: WORLD_WIDTH,
      height: WORLD_HEIGHT,
      radius: radius.value,
      gradient: GRADIENTS[gradientName.value],
      maxIntensity: 'auto',
      resolution: options.adaptiveResolution ? 'adaptive' : 1,
      aggregation: options.aggregation,
      worker: options.worker,
      decay: isTrail ? 0.02 : 0,
    })
    world.addChild(heatmap as never)

    let screenWidth = el.clientWidth
    let screenHeight = el.clientHeight
    let fitScale = 0.92 * Math.min(screenWidth / WORLD_WIDTH, screenHeight / WORLD_HEIGHT)
    const transform = { x: 0, y: 0, scale: fitScale, rotation: 0 }

    function syncTransform() {
      world.position.set(transform.x, transform.y)
      world.scale.set(transform.scale)
      world.rotation = transform.rotation
      view.zoom = Math.round((transform.scale / fitScale) * 100) / 100
      view.rotation = Math.round((transform.rotation * 180) / Math.PI)
    }

    function screenToWorld(x: number, y: number) {
      const dx = x - transform.x
      const dy = y - transform.y
      const cos = Math.cos(transform.rotation)
      const sin = Math.sin(transform.rotation)
      return {
        x: (cos * dx + sin * dy) / transform.scale,
        y: (-sin * dx + cos * dy) / transform.scale,
      }
    }

    function placeWorldPointAt(worldPoint: { x: number; y: number }, screenX: number, screenY: number) {
      const cos = Math.cos(transform.rotation)
      const sin = Math.sin(transform.rotation)
      const scaledX = worldPoint.x * transform.scale
      const scaledY = worldPoint.y * transform.scale
      transform.x = screenX - (cos * scaledX - sin * scaledY)
      transform.y = screenY - (sin * scaledX + cos * scaledY)
    }

    function reset() {
      transform.scale = fitScale
      transform.rotation = 0
      transform.x = (screenWidth - WORLD_WIDTH * fitScale) / 2
      transform.y = (screenHeight - WORLD_HEIGHT * fitScale) / 2
      syncTransform()
    }

    function zoomAt(factor: number, screenX: number, screenY: number) {
      const anchor = screenToWorld(screenX, screenY)
      transform.scale = Math.min(fitScale * 30, Math.max(fitScale * 0.5, transform.scale * factor))
      placeWorldPointAt(anchor, screenX, screenY)
      syncTransform()
    }

    function rotateAt(delta: number, screenX: number, screenY: number) {
      const anchor = screenToWorld(screenX, screenY)
      transform.rotation = Math.atan2(
        Math.sin(transform.rotation + delta),
        Math.cos(transform.rotation + delta),
      )
      placeWorldPointAt(anchor, screenX, screenY)
      syncTransform()
    }

    function setPointCount(count: number) {
      if (isTrail) return
      heatmap.setRaw(
        staticPoints,
        Math.min(count, staticPoints.length / 3),
      )
    }

    reset()
    setPointCount(pointCount.value)

    let dragPointer: number | undefined
    let dragX = 0
    let dragY = 0

    function onPointerDown(event: PointerEvent) {
      if (event.button !== 0) return
      dragPointer = event.pointerId
      dragX = event.clientX
      dragY = event.clientY
      view.panning = true
      el.setPointerCapture(event.pointerId)
      event.preventDefault()
    }

    function addTrailPoint(event: PointerEvent) {
      const rect = el.getBoundingClientRect()
      const point = screenToWorld(event.clientX - rect.left, event.clientY - rect.top)
      if (point.x < 0 || point.x > WORLD_WIDTH || point.y < 0 || point.y > WORLD_HEIGHT) return
      heatmap.addPoint({ ...point, value: 1 })
    }

    function onPointerMove(event: PointerEvent) {
      if (dragPointer === event.pointerId) {
        transform.x += event.clientX - dragX
        transform.y += event.clientY - dragY
        dragX = event.clientX
        dragY = event.clientY
        syncTransform()
        return
      }
      if (isTrail) addTrailPoint(event)
    }

    function finishPointer(event: PointerEvent) {
      if (dragPointer !== event.pointerId) return
      dragPointer = undefined
      view.panning = false
      if (el.hasPointerCapture(event.pointerId)) el.releasePointerCapture(event.pointerId)
    }

    function onWheel(event: WheelEvent) {
      if (!event.ctrlKey && !event.metaKey) return
      event.preventDefault()
      const rect = el.getBoundingClientRect()
      const unit = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16 : event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? screenHeight : 1
      zoomAt(Math.exp(-event.deltaY * unit * 0.0015), event.clientX - rect.left, event.clientY - rect.top)
    }

    function onKeyDown(event: KeyboardEvent) {
      const panStep = 24
      if (event.key === 'ArrowLeft') transform.x += panStep
      else if (event.key === 'ArrowRight') transform.x -= panStep
      else if (event.key === 'ArrowUp') transform.y += panStep
      else if (event.key === 'ArrowDown') transform.y -= panStep
      else if (event.key === '+' || event.key === '=') zoomAt(1.2, screenWidth / 2, screenHeight / 2)
      else if (event.key === '-') zoomAt(1 / 1.2, screenWidth / 2, screenHeight / 2)
      else if (event.key === '[') rotateAt(-ROTATION_STEP, screenWidth / 2, screenHeight / 2)
      else if (event.key === ']') rotateAt(ROTATION_STEP, screenWidth / 2, screenHeight / 2)
      else if (event.key === '0') reset()
      else return
      event.preventDefault()
      syncTransform()
    }

    el.addEventListener('pointerdown', onPointerDown)
    el.addEventListener('pointermove', onPointerMove)
    el.addEventListener('pointerup', finishPointer)
    el.addEventListener('pointercancel', finishPointer)
    el.addEventListener('wheel', onWheel, { passive: false })
    el.addEventListener('keydown', onKeyDown)

    const observer = new ResizeObserver(() => {
      const nextWidth = el.clientWidth
      const nextHeight = el.clientHeight
      if (nextWidth === 0 || nextHeight === 0) return

      const center = screenToWorld(screenWidth / 2, screenHeight / 2)
      const relativeZoom = transform.scale / fitScale
      screenWidth = nextWidth
      screenHeight = nextHeight
      fitScale = 0.92 * Math.min(screenWidth / WORLD_WIDTH, screenHeight / WORLD_HEIGHT)
      transform.scale = fitScale * relativeZoom
      placeWorldPointAt(center, screenWidth / 2, screenHeight / 2)
      syncTransform()
    })
    observer.observe(el)

    let emaFps = 0
    let emaMs = 0
    let frames = 0
    let time = 0

    app.ticker.add((ticker) => {
      time += ticker.deltaMS

      if (isTrail) {
        const trailPerFrame = Math.max(1, Math.round(pointCount.value / 60_000))
        for (let i = 0; i < trailPerFrame; i++) {
          const t = time / 1000 + i * 0.05
          heatmap.addPoint({
            x: WORLD_WIDTH * (0.5 + 0.42 * Math.sin(t * 1.7)),
            y: WORLD_HEIGHT * (0.5 + 0.42 * Math.sin(t * 2.3)),
            value: 1,
          })
        }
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
        const resolution = heatmap.currentResolution
        stats.resolution = resolution != null
          ? `${Math.round(resolution * 100)}%`
          : options.adaptiveResolution
            ? 'adaptive'
            : '100%'
      }
    })
    const unbindTickerVisibility = bindTickerVisibility(frame, app.ticker)

    playgroundHandle = {
      app,
      heatmap,
      world,
      reset,
      rotate: (delta) => rotateAt(delta, screenWidth / 2, screenHeight / 2),
      zoom: (factor) => zoomAt(factor, screenWidth / 2, screenHeight / 2),
      setPointCount,
    }
    ;(window as unknown as { __playground?: PlaygroundHandle }).__playground = playgroundHandle

    cleanup = () => {
      unbindTickerVisibility()
      app.ticker.stop()
      observer.disconnect()
      el.removeEventListener('pointerdown', onPointerDown)
      el.removeEventListener('pointermove', onPointerMove)
      el.removeEventListener('pointerup', finishPointer)
      el.removeEventListener('pointercancel', finishPointer)
      el.removeEventListener('wheel', onWheel)
      el.removeEventListener('keydown', onKeyDown)
      const hooks = window as unknown as { __playground?: PlaygroundHandle }
      if (hooks.__playground?.app === app) delete hooks.__playground
      view.panning = false
      // Object-form destruction keeps Pixi's shared resource pools available
      // to the other live demos on this page.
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

watch([backend, mode, worker, aggregation, adaptiveResolution], scheduleRebuild)
watch(radius, (value) => playgroundHandle?.heatmap.setRadius(value))
watch(gradientName, (name) => playgroundHandle?.heatmap.setGradient(GRADIENTS[name]))
watch(pointCount, (count) => playgroundHandle?.setPointCount(count))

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
        ref="canvasHost"
        class="absolute inset-0 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-neutral-500"
        :class="view.panning ? 'cursor-grabbing' : 'cursor-grab'"
        tabindex="0"
        role="application"
        aria-label="Interactive heatmap: drag to pan, hold Control or Command while scrolling to zoom, and use the rotation controls."
        aria-keyshortcuts="ArrowUp ArrowDown ArrowLeft ArrowRight + - [ ] 0"
      />
      <div
        v-if="error"
        class="absolute inset-0 z-10 flex items-center justify-center p-6 text-center text-sm text-neutral-500 dark:text-neutral-400"
      >
        {{ error }}
      </div>
      <div
        class="pointer-events-none absolute left-3 top-3 z-10 rounded-md bg-white/80 px-2 py-1 font-mono text-[11px] text-neutral-500 backdrop-blur dark:bg-neutral-950/80 dark:text-neutral-400"
      >
        <span class="sm:hidden">drag to pan</span>
        <span class="hidden sm:inline">drag to pan · ⌘/Ctrl + scroll to zoom</span>
      </div>
      <div
        class="absolute right-3 top-3 z-10 inline-flex rounded-lg border border-neutral-200 bg-white/90 p-0.5 shadow-sm backdrop-blur dark:border-neutral-700 dark:bg-neutral-950/90"
      >
        <button
          type="button"
          class="rounded-md px-2 py-1 text-sm text-neutral-500 transition-colors hover:bg-neutral-100 hover:text-neutral-900 dark:text-neutral-400 dark:hover:bg-neutral-800 dark:hover:text-neutral-100"
          aria-label="Rotate heatmap counterclockwise"
          title="Rotate counterclockwise"
          @click="rotateView(-ROTATION_STEP)"
        >
          ⟲
        </button>
        <button
          type="button"
          class="rounded-md px-2 py-1 text-sm text-neutral-500 transition-colors hover:bg-neutral-100 hover:text-neutral-900 dark:text-neutral-400 dark:hover:bg-neutral-800 dark:hover:text-neutral-100"
          aria-label="Rotate heatmap clockwise"
          title="Rotate clockwise"
          @click="rotateView(ROTATION_STEP)"
        >
          ⟳
        </button>
        <button
          type="button"
          class="rounded-md px-2 py-1 text-xs font-medium text-neutral-500 transition-colors hover:bg-neutral-100 hover:text-neutral-900 dark:text-neutral-400 dark:hover:bg-neutral-800 dark:hover:text-neutral-100"
          @click="resetView"
        >
          reset
        </button>
      </div>
    </div>

    <!-- stats -->
    <div
      class="flex flex-wrap items-center gap-x-6 gap-y-1 border-t border-neutral-200 bg-white px-4 py-2.5 font-mono text-xs text-neutral-500 dark:border-neutral-800 dark:bg-neutral-950 dark:text-neutral-400"
    >
      <span><strong class="font-medium text-neutral-900 dark:text-neutral-100">{{ stats.fps }}</strong> fps</span>
      <span><strong class="font-medium text-neutral-900 dark:text-neutral-100">{{ stats.frameMs }}</strong> ms update</span>
      <span><strong class="font-medium text-neutral-900 dark:text-neutral-100">{{ formatCount(pointCount) }}</strong> points</span>
      <span>view <strong class="font-medium text-neutral-900 dark:text-neutral-100">{{ view.zoom }}× · {{ view.rotation }}°</strong></span>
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
            Worker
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
