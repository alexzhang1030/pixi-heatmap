<script setup lang="ts">
import { useElementSize, useMediaQuery } from '@vueuse/core'
import type { HeatmapLayerLike } from '~/utils/heatmap-contract'
import { bindTickerVisibility } from '~/utils/ticker-visibility'

type Backend = 'webgl' | 'webgpu'
type ExternalGpu = { adapter: GPUAdapter; device: GPUDevice }

// EPSG:3857 web mercator — the same projection the map tiles use, so the
// heatmap and the base map share one world space (meters, re-origined to the
// data bbox center; y flipped so north is up).
const EARTH_R = 6378137
const EARTH_CIRC = 2 * Math.PI * EARTH_R
const TILE_MIN_Z = 9
const TILE_MAX_Z = 18
// The heatmap layer's width/height are also its accumulation-texture size in
// px (× resolution scale), so raw 3857 meters (~54 km) would blow past GPU
// texture limits. Shrink the shared world space: 1 world unit = 50 m.
const WORLD_SCALE = 1 / 50
const VIEWPORT_GRADIENT = {
  0: 'transparent',
  0.004: 'blue',
  0.016: 'cyan',
  0.178: 'yellow',
  1: 'red',
}

function mercX(lng: number) {
  return (EARTH_R * lng * Math.PI) / 180
}
function mercY(lat: number) {
  return EARTH_R * Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360))
}

async function createHighPrecisionGpu(): Promise<ExternalGpu | undefined> {
  const adapter = await navigator.gpu?.requestAdapter()

  if (!adapter) return undefined

  const preferredFeatures = [
    'texture-compression-bc',
    'texture-compression-astc',
    'texture-compression-etc2',
    'float32-blendable',
    'float32-filterable',
  ] as const
  const requiredFeatures = preferredFeatures.filter((feature) =>
    adapter.features.has(feature),
  )
  const device = await adapter.requestDevice({ requiredFeatures })

  return { adapter, device }
}

const host = ref<HTMLElement | null>(null)
const canvasHost = ref<HTMLElement | null>(null)
const error = ref('')
const loading = ref(true)

const backend = ref<Backend>('webgl')
const stats = reactive({ fps: 0, frameMs: 0, zoom: 1, rotation: 0 })

const { width: hostWidth, height: hostHeight } = useElementSize(host)
const isCoarsePointer = useMediaQuery('(pointer: coarse)')
const colorMode = useColorMode()

const hint = computed(() =>
  isCoarsePointer.value
    ? 'drag to pan · pinch to zoom · ⟲/⟳ to rotate'
    : '⌘/Ctrl + scroll to zoom · middle-drag to pan · ⟲/⟳ to rotate',
)

interface ViewportHandle {
  resize: (w: number, h: number) => void
  setTiles: (style: 'dark' | 'light') => void
  rotate: (delta: number) => void
}

let viewportHandle: ViewportHandle | undefined
let cleanup: (() => void) | undefined
let rebuildTimer: ReturnType<typeof setTimeout> | undefined
let rebuilding = false
let pendingRebuild = false

type Pixi = Awaited<ReturnType<typeof loadPixiHeatmap>>['pixi']

/**
 * Minimal slippy-map layer: covers the viewport's visible rect with OSM tiles
 * at the zoom level matching the current viewport scale. Tiles are positioned
 * in the shared 3857 world space, so pan/zoom/rotate need nothing else.
 */
function createTileLayer(pixi: Pixi, viewport: any, origin: { x: number; y: number }) {
  const container = new pixi.Container()
  const sprites = new Map<string, any>()
  let style: 'dark' | 'light' = 'dark'
  let generation = 0

  const tileUrl = (z: number, x: number, y: number) => {
    const retina = window.devicePixelRatio > 1.5 ? '@2x' : ''
    return `https://basemaps.cartocdn.com/${style}_all/${z}/${x}/${y}${retina}.png`
  }

  function update() {
    // viewport units → meters: scale.x is px/unit, so px/m = scale * WORLD_SCALE
    const metersPerPx = 1 / (viewport.scale.x * WORLD_SCALE)
    const z = Math.min(
      TILE_MAX_Z,
      Math.max(TILE_MIN_Z, Math.round(Math.log2(EARTH_CIRC / (256 * metersPerPx)))),
    )
    const tileMeters = EARTH_CIRC / 2 ** z
    // Screen corners form the visible world bounds at every rotation.
    const corners = [
      viewport.toWorld(0, 0),
      viewport.toWorld(viewport.screenWidth, 0),
      viewport.toWorld(viewport.screenWidth, viewport.screenHeight),
      viewport.toWorld(0, viewport.screenHeight),
    ]
    const minX = Math.min(...corners.map((point) => point.x)) / WORLD_SCALE
    const maxX = Math.max(...corners.map((point) => point.x)) / WORLD_SCALE
    const minY = Math.min(...corners.map((point) => point.y)) / WORLD_SCALE
    const maxY = Math.max(...corners.map((point) => point.y)) / WORLD_SCALE
    // local world → global 3857: X = lx + origin.x, Y = origin.y - ly
    const tx0 = Math.max(0, Math.floor((minX + origin.x + EARTH_CIRC / 2) / tileMeters))
    const ty0 = Math.max(0, Math.floor((EARTH_CIRC / 2 - (origin.y - minY)) / tileMeters))
    const tx1 = Math.min(2 ** z - 1, Math.floor((maxX + origin.x + EARTH_CIRC / 2) / tileMeters))
    const ty1 = Math.min(2 ** z - 1, Math.floor((EARTH_CIRC / 2 - (origin.y - maxY)) / tileMeters))

    const gen = generation
    const needed = new Set<string>()
    for (let tx = tx0; tx <= tx1; tx++) {
      for (let ty = ty0; ty <= ty1; ty++) {
        const key = `${style}/${z}/${tx}/${ty}`
        needed.add(key)
        if (sprites.has(key)) continue
        const sprite = new pixi.Sprite(pixi.Texture.EMPTY)
        sprite.position.set(
          (-EARTH_CIRC / 2 + tx * tileMeters - origin.x) * WORLD_SCALE,
          -(EARTH_CIRC / 2 - ty * tileMeters - origin.y) * WORLD_SCALE,
        )
        sprite.width = sprite.height = tileMeters * WORLD_SCALE
        sprites.set(key, sprite)
        container.addChild(sprite)
        pixi.Assets.load(tileUrl(z, tx, ty))
          .then((texture: any) => {
            if (generation === gen && sprites.get(key) === sprite) sprite.texture = texture
          })
          .catch(() => {})
      }
    }
    for (const [key, sprite] of sprites) {
      if (!needed.has(key)) {
        sprites.delete(key)
        sprite.destroy()
      }
    }
  }

  function setStyle(next: 'dark' | 'light') {
    if (next === style) return
    style = next
    generation++
    for (const [, sprite] of sprites) sprite.destroy()
    sprites.clear()
    update()
  }

  viewport.on('moved', update)
  return { container, update, setStyle }
}

async function rebuild() {
  if (rebuilding) {
    pendingRebuild = true
    return
  }
  rebuilding = true
  error.value = ''
  loading.value = true
  cleanup?.()
  cleanup = undefined
  viewportHandle = undefined

  const el = canvasHost.value
  let ownedGpu: ExternalGpu | undefined
  try {
    if (!el) return
    // wipe the previous renderer's canvas (this node is canvas-only — the
    // Vue-rendered overlays live on siblings, so this stays safe)
    el.innerHTML = ''

    const [{ Viewport }, { pixi, HeatmapLayer }, metaRes, geoRes] = await Promise.all([
      import('pixi-viewport'),
      loadPixiHeatmap(),
      fetch('/data/nyc-taxi.json'),
      fetch('/data/nyc-taxi-geo.bin'),
    ])
    const meta = (await metaRes.json()) as { bbox: [number, number, number, number]; total: number }
    const geo = new Float32Array(await geoRes.arrayBuffer())

    // world origin: bbox center in 3857; world size in shrunk world units
    const [minLng, minLat, maxLng, maxLat] = meta.bbox
    const origin = {
      x: (mercX(minLng) + mercX(maxLng)) / 2,
      y: (mercY(minLat) + mercY(maxLat)) / 2,
    }
    const worldWidth = (mercX(maxLng) - mercX(minLng)) * WORLD_SCALE
    const worldHeight = (mercY(maxLat) - mercY(minLat)) * WORLD_SCALE

    if (backend.value === 'webgpu') {
      ownedGpu = await createHighPrecisionGpu()
    }

    const app = new pixi.Application()
    await app.init({
      preference: backend.value,
      webgpu: ownedGpu ? { gpu: ownedGpu } : undefined,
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
      worldWidth,
      worldHeight,
      // non-passive wheel so we can preventDefault() while ctrl-zooming —
      // without this the page scrolls (or the browser page-zooms on a
      // trackpad pinch) at the same time
      passiveWheel: false,
      events: app.renderer.events,
    })
    app.stage.addChild(viewport as never)

    // frame the data, then clamp zoom relative to that framing
    const fitScale = 0.92 * Math.min(el.clientWidth / worldWidth, el.clientHeight / worldHeight)
    viewport.setZoom(fitScale)
    viewport.moveCenter(0, 0)

    viewport
      .drag({ mouseButtons: 'middle' }) // touch pan is unaffected (filter is mouse-only)
      .pinch()
      .decelerate()
      .clampZoom({ minScale: fitScale * 0.6, maxScale: fitScale * 80 })
      .wheel({
        keyToPress: ['ControlLeft', 'ControlRight', 'MetaLeft', 'MetaRight'],
        trackpadPinch: true,
      })

    // The wheel plugin's keyToPress gate only tracks physical keys, but a
    // trackpad pinch arrives as a ctrlKey wheel event with no keydown — it
    // would fall through to a browser page-zoom. Let ctrlKey events through
    // the gate so they always zoom the map (and get preventDefault'ed).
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

    // base map under the heatmap
    const tiles = createTileLayer(pixi, viewport, origin)
    viewport.addChild(tiles.container as never)
    tiles.setStyle(colorMode.value === 'dark' ? 'dark' : 'light')
    tiles.update()

    // taxi pickups → layer-local points ([0, worldWidth]×[0, worldHeight],
    // north up); the layer itself is then positioned so its local (0,0) lands
    // on the shared 3857 world space the tiles use
    const minMercX = mercX(minLng)
    const maxMercY = mercY(maxLat)
    const points = new Float32Array((geo.length / 2) * 3)
    for (let i = 0; i < geo.length; i += 2) {
      const offset = (i / 2) * 3

      points[offset] = (mercX(geo[i]!) - minMercX) * WORLD_SCALE
      points[offset + 1] = (maxMercY - mercY(geo[i + 1]!)) * WORLD_SCALE
      points[offset + 2] = 1
    }

    // Transform tracking stays automatic. This wide-range camera demo keeps
    // the exact point field on screen so rapid reversals retain one spatial
    // representation. Desktop renders all 150k points in one instanced draw.
    const heatmapMinZoom = fitScale
    const heatmapMaxZoom = fitScale * 40
    const heatmap: HeatmapLayerLike = new HeatmapLayer({
      width: worldWidth,
      height: worldHeight,
      radius: 14,
      minZoom: heatmapMinZoom,
      maxZoom: heatmapMaxZoom,
      aggregation: false,
      accumulationPrecision: 'high',
      gradient: VIEWPORT_GRADIENT,
      maxIntensity: 'auto',
      minOpacity: 0.12,
      resolution: 1,
    })
    heatmap.setRaw(points)
    ;(heatmap as never as { position: { set: (x: number, y: number) => void } }).position.set(
      -worldWidth / 2,
      -worldHeight / 2,
    )
    viewport.addChild(heatmap as never)

    function rotateMap(delta: number) {
      const center = viewport.toWorld(viewport.screenWidth / 2, viewport.screenHeight / 2)
      viewport.pivot.set(center.x, center.y)
      viewport.position.set(viewport.screenWidth / 2, viewport.screenHeight / 2)
      viewport.rotation += delta
      tiles.update()
    }

    // debug/e2e hook
    ;(window as unknown as { __hm?: unknown }).__hm = {
      app,
      heatmap,
      viewport,
      pixi,
      Viewport,
      HeatmapLayer,
      rotate: rotateMap,
      zoomBounds: {
        min: heatmapMinZoom,
        max: heatmapMaxZoom,
      },
    }

    viewportHandle = {
      resize: (w, h) => {
        const center = viewport.toWorld(viewport.screenWidth / 2, viewport.screenHeight / 2)
        viewport.resize(w, h, worldWidth, worldHeight)
        viewport.pivot.set(center.x, center.y)
        viewport.position.set(w / 2, h / 2)
        tiles.update()
      },
      setTiles: (style) => tiles.setStyle(style),
      rotate: rotateMap,
    }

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
        stats.zoom = Math.round((viewport.scale.x / fitScale) * 100) / 100
        stats.rotation = Math.round((viewport.rotation * 180) / Math.PI)
      }
    })
    const unbindTickerVisibility = bindTickerVisibility(el, app.ticker)

    loading.value = false

    cleanup = () => {
      unbindTickerVisibility()
      app.ticker.stop()
      // NOTE: do not pass `true` here — that releases pixi's global resource
      // pools (shared batch pool etc.) and crashes any other live pixi app on
      // the page (the hero demo) with "Cannot read properties of null".
      app.destroy({ removeView: true }, { children: true })
      ownedGpu?.device.destroy()
    }
  } catch (e) {
    ownedGpu?.device.destroy()
    error.value = e instanceof Error ? e.message : String(e)
    loading.value = false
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

function rotateViewport(delta: number) {
  viewportHandle?.rotate(delta)
}

watch(backend, scheduleRebuild)

watch([hostWidth, hostHeight], ([w, h]) => {
  if (w > 0 && h > 0) viewportHandle?.resize(w, h)
})

watch(
  () => colorMode.value,
  (mode) => viewportHandle?.setTiles(mode === 'dark' ? 'dark' : 'light'),
)

onMounted(() => void rebuild())

onBeforeUnmount(() => {
  clearTimeout(rebuildTimer)
  cleanup?.()
})
</script>

<template>
  <div class="overflow-hidden rounded-xl border border-neutral-200 dark:border-neutral-800">
    <!-- canvas -->
    <div ref="host" class="relative h-72 touch-none bg-neutral-100 dark:bg-neutral-950 sm:h-96">
      <div ref="canvasHost" class="absolute inset-0" />
      <div
        v-if="loading && !error"
        class="pointer-events-none absolute inset-0 z-10 flex items-center justify-center text-sm text-neutral-400 dark:text-neutral-500"
      >
        loading map…
      </div>
      <div
        v-if="error"
        class="absolute inset-0 z-10 flex items-center justify-center p-6 text-center text-sm text-neutral-500 dark:text-neutral-400"
      >
        {{ error }}
      </div>
      <div
        class="pointer-events-none absolute left-3 top-3 z-10 rounded-md bg-white/80 px-2 py-1 font-mono text-[11px] text-neutral-500 backdrop-blur dark:bg-neutral-950/80 dark:text-neutral-400"
      >
        {{ hint }}
      </div>
      <div
        class="pointer-events-none absolute bottom-2 right-3 z-10 font-sans text-[10px] text-neutral-400 dark:text-neutral-500"
      >
        © OpenStreetMap contributors © CARTO · NYC TLC
      </div>
    </div>

    <!-- stats -->
    <div
      class="flex flex-wrap items-center gap-x-6 gap-y-1 border-t border-neutral-200 bg-white px-4 py-2.5 font-mono text-xs text-neutral-500 dark:border-neutral-800 dark:bg-neutral-950 dark:text-neutral-400"
    >
      <span><strong class="font-medium text-neutral-900 dark:text-neutral-100">{{ stats.fps }}</strong> fps</span>
      <span><strong class="font-medium text-neutral-900 dark:text-neutral-100">{{ stats.frameMs }}</strong> ms update</span>
      <span>zoom <strong class="font-medium text-neutral-900 dark:text-neutral-100">{{ stats.zoom }}×</strong></span>
      <span>rotation <strong class="font-medium text-neutral-900 dark:text-neutral-100">{{ stats.rotation }}°</strong></span>
      <span class="hidden sm:inline"><strong class="font-medium text-neutral-900 dark:text-neutral-100">150k</strong> pickups</span>
      <span class="ml-auto uppercase">{{ backend }}</span>
    </div>

    <!-- controls -->
    <div
      class="flex flex-wrap items-center gap-3 border-t border-neutral-200 bg-neutral-50 px-4 py-3 text-sm dark:border-neutral-800 dark:bg-neutral-900/60"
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
      <div class="ml-auto inline-flex rounded-lg border border-neutral-200 bg-white p-0.5 dark:border-neutral-700 dark:bg-neutral-950">
        <button
          type="button"
          class="rounded-md px-2.5 py-1 text-sm leading-none text-neutral-500 transition-colors hover:bg-neutral-100 hover:text-neutral-900 dark:text-neutral-400 dark:hover:bg-neutral-800 dark:hover:text-neutral-100"
          aria-label="Rotate map counterclockwise"
          title="Rotate counterclockwise"
          @click="rotateViewport(-Math.PI / 12)"
        >
          ⟲
        </button>
        <button
          type="button"
          class="rounded-md px-2.5 py-1 text-sm leading-none text-neutral-500 transition-colors hover:bg-neutral-100 hover:text-neutral-900 dark:text-neutral-400 dark:hover:bg-neutral-800 dark:hover:text-neutral-100"
          aria-label="Rotate map clockwise"
          title="Rotate clockwise"
          @click="rotateViewport(Math.PI / 12)"
        >
          ⟳
        </button>
      </div>
    </div>
  </div>
</template>
