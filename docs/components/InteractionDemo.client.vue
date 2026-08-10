<script setup lang="ts">
import { useElementSize, useMediaQuery, useTimeoutFn } from '@vueuse/core'
import { useTemplateRef } from 'vue'
import type { HeatmapLayerLike } from '~/utils/heatmap-contract'
import type { HeatmapPalette } from '~/utils/heatmap-palette'
import {
  createHeatmapGradient,
  DEFAULT_HEATMAP_PALETTE,
  isDefaultHeatmapPalette,
  randomHeatmapPalette,
} from '~/utils/heatmap-palette'
import {
  createManualCamera,
  type InteractionCamera,
} from '~/utils/manual-camera'
import { bindTickerVisibility } from '~/utils/ticker-visibility'
import {
  createHighPrecisionGpu,
  type ExternalGpu,
} from '~/utils/webgpu-device'

type InteractionDriver = 'manual' | 'viewport'
type Backend = 'webgl' | 'webgpu'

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
const CAMERA_MIN_SCALE_RATIO = 0.6
const CAMERA_MAX_SCALE_RATIO = 80
const PALETTE_LABELS = ['low', 'medium', 'high', 'peak'] as const

function mercX(lng: number) {
  return (EARTH_R * lng * Math.PI) / 180
}
function mercY(lat: number) {
  return EARTH_R * Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360))
}

const host = useTemplateRef<HTMLElement>('host')
const canvasHost = useTemplateRef<HTMLElement>('canvasHost')
const error = ref('')
const loading = ref(true)

const driver = defineModel<InteractionDriver>('driver', {
  default: 'viewport',
})
const backend = ref<Backend>('webgl')
const stats = reactive({ fps: 0, frameMs: 0, zoom: 1, rotation: 0 })
const palette = ref<HeatmapPalette>([...DEFAULT_HEATMAP_PALETTE])

const { width: hostWidth, height: hostHeight } = useElementSize(host)
const isCoarsePointer = useMediaQuery('(pointer: coarse)')
const colorMode = useColorMode()
const paletteIsDefault = computed(() => isDefaultHeatmapPalette(palette.value))
const palettePreview = computed(
  () =>
    `linear-gradient(90deg, transparent 0%, ${palette.value[0]} 25%, ${palette.value[1]} 50%, ${palette.value[2]} 75%, ${palette.value[3]} 100%)`,
)

const hint = computed(() =>
  isCoarsePointer.value
    ? 'drag to pan · pinch to zoom · ⟲/⟳ to rotate'
    : '⌘/Ctrl + scroll to zoom · middle-drag to pan · ⟲/⟳ to rotate',
)

interface InteractionHandle {
  resize: (w: number, h: number) => void
  setTiles: (style: 'dark' | 'light') => void
  setGradient: (gradient: Record<number, string>) => void
  rotate: (delta: number) => void
}

let interactionHandle: InteractionHandle | undefined
let cleanup: (() => void) | undefined
let rebuilding = false
let pendingRebuild = false

type Pixi = Awaited<ReturnType<typeof loadPixiHeatmap>>['pixi']

/**
 * Minimal slippy-map layer: covers the viewport's visible rect with OSM tiles
 * at the zoom level matching the current viewport scale. Tiles are positioned
 * in the shared 3857 world space, so pan/zoom/rotate need nothing else.
 */
function createTileLayer(
  pixi: Pixi,
  camera: InteractionCamera,
  origin: { x: number; y: number },
) {
  const container = new pixi.Container()
  let activeLayer = new pixi.Container()
  container.addChild(activeLayer)
  let pendingLayer: InstanceType<typeof pixi.Container> | undefined
  let style: 'dark' | 'light' = 'dark'
  let generation = 0
  let desiredKey = ''
  let destroyed = false

  const tileUrl = (z: number, x: number, y: number) => {
    const retina = window.devicePixelRatio > 1.5 ? '@2x' : ''
    return `https://basemaps.cartocdn.com/${style}_all/${z}/${x}/${y}${retina}.png`
  }

  function update() {
    // World units → meters: camera scale is px/unit.
    const metersPerPx = 1 / (camera.scale * WORLD_SCALE)
    const z = Math.min(
      TILE_MAX_Z,
      Math.max(TILE_MIN_Z, Math.round(Math.log2(EARTH_CIRC / (256 * metersPerPx)))),
    )
    const tileMeters = EARTH_CIRC / 2 ** z
    // Screen corners form the visible world bounds at every rotation.
    const corners = [
      camera.toWorld(0, 0),
      camera.toWorld(camera.screenWidth, 0),
      camera.toWorld(camera.screenWidth, camera.screenHeight),
      camera.toWorld(0, camera.screenHeight),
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

    const requestedStyle = style
    const requestedTiles: Array<{ key: string; tx: number; ty: number; url: string }> = []
    for (let tx = tx0; tx <= tx1; tx++) {
      for (let ty = ty0; ty <= ty1; ty++) {
        requestedTiles.push({
          key: `${requestedStyle}/${z}/${tx}/${ty}`,
          tx,
          ty,
          url: tileUrl(z, tx, ty),
        })
      }
    }

    const nextKey = requestedTiles.map((tile) => tile.key).join('|')
    if (nextKey === desiredKey) return
    desiredKey = nextKey
    const requestGeneration = ++generation

    // Retain the populated generation until its replacement is complete.
    // See ../../.agents/docs/gotchas.md#pixi-viewport-integration-traps-v603
    clearPendingLayer()
    const loadsIntoActiveLayer = activeLayer.children.length === 0
    const nextLayer = loadsIntoActiveLayer
      ? activeLayer
      : new pixi.Container()
    if (!loadsIntoActiveLayer) {
      pendingLayer = nextLayer
    }
    let loadedTileCount = 0

    for (const tile of requestedTiles) {
      pixi.Assets.load(tile.url)
        .then((texture: any) => {
          if (
            destroyed ||
            generation !== requestGeneration ||
            style !== requestedStyle ||
            (loadsIntoActiveLayer
              ? activeLayer !== nextLayer
              : pendingLayer !== nextLayer)
          ) {
            return
          }

          const sprite = new pixi.Sprite(texture)
          sprite.position.set(
            (-EARTH_CIRC / 2 + tile.tx * tileMeters - origin.x) * WORLD_SCALE,
            -(EARTH_CIRC / 2 - tile.ty * tileMeters - origin.y) * WORLD_SCALE,
          )
          sprite.width = sprite.height = tileMeters * WORLD_SCALE
          nextLayer.addChild(sprite)

          loadedTileCount++
          if (
            !loadsIntoActiveLayer &&
            loadedTileCount === requestedTiles.length
          ) {
            const previousLayer = activeLayer
            if (nextLayer.parent !== container) {
              container.addChild(nextLayer)
            }
            container.removeChild(previousLayer)
            previousLayer.destroy({ children: true })
            activeLayer = nextLayer
            pendingLayer = undefined
          }
        })
        .catch(() => {
          if (generation === requestGeneration) desiredKey = ''
        })
    }
  }

  function clearPendingLayer() {
    if (!pendingLayer) return
    if (pendingLayer.parent === container) {
      container.removeChild(pendingLayer)
    }
    if (!pendingLayer.destroyed) {
      pendingLayer.destroy({ children: true })
    }
    pendingLayer = undefined
  }

  function clearActiveLayer() {
    if (activeLayer.parent === container) {
      container.removeChild(activeLayer)
    }
    if (!activeLayer.destroyed) {
      activeLayer.destroy({ children: true })
    }
  }

  function setStyle(next: 'dark' | 'light') {
    if (next === style) return
    style = next
    desiredKey = ''
    update()
  }

  const unbindMoved = camera.onMoved(update)

  return {
    container,
    update,
    setStyle,
    destroy() {
      unbindMoved()
      destroyed = true
      generation++
      desiredKey = ''
      clearPendingLayer()
      clearActiveLayer()
    },
  }
}

function createViewportCamera(
  Viewport: any,
  app: any,
  canvasElement: HTMLElement,
  worldWidth: number,
  worldHeight: number,
  fitScale: number,
): InteractionCamera {
  const viewport = new Viewport({
    screenWidth: canvasElement.clientWidth,
    screenHeight: canvasElement.clientHeight,
    worldWidth,
    worldHeight,
    passiveWheel: false,
    events: app.renderer.events,
  })
  const callbacks = new Set<() => void>()
  const notifyMoved = () => {
    for (const callback of callbacks) callback()
  }

  app.stage.addChild(viewport as never)
  viewport.setZoom(fitScale)
  viewport.moveCenter(0, 0)
  viewport
    .drag({ mouseButtons: 'middle' })
    .pinch()
    .decelerate()
    .clampZoom({
      minScale: fitScale * CAMERA_MIN_SCALE_RATIO,
      maxScale: fitScale * CAMERA_MAX_SCALE_RATIO,
    })
    .wheel({
      keyToPress: ['ControlLeft', 'ControlRight', 'MetaLeft', 'MetaRight'],
      trackpadPinch: true,
    })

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
  viewport.on('moved', notifyMoved)

  return {
    container: viewport,
    get scale() {
      return viewport.scale.x
    },
    get rotation() {
      return viewport.rotation
    },
    get screenWidth() {
      return viewport.screenWidth
    },
    get screenHeight() {
      return viewport.screenHeight
    },
    toWorld(x, y) {
      return viewport.toWorld(x, y)
    },
    panBy(dx, dy) {
      viewport.position.x += dx
      viewport.position.y += dy
      notifyMoved()
    },
    zoomBy(factor, x, y) {
      const anchor = viewport.toWorld(x, y)
      const nextScale = Math.min(
        fitScale * CAMERA_MAX_SCALE_RATIO,
        Math.max(
          fitScale * CAMERA_MIN_SCALE_RATIO,
          viewport.scale.x * factor,
        ),
      )

      viewport.scale.set(nextScale)

      const moved = viewport.toScreen(anchor)

      viewport.position.x += x - moved.x
      viewport.position.y += y - moved.y
      notifyMoved()
    },
    rotate(delta) {
      const center = viewport.toWorld(
        viewport.screenWidth / 2,
        viewport.screenHeight / 2,
      )

      viewport.pivot.set(center.x, center.y)
      viewport.position.set(
        viewport.screenWidth / 2,
        viewport.screenHeight / 2,
      )
      viewport.rotation += delta
      notifyMoved()
    },
    resize(width, height) {
      const center = viewport.toWorld(
        viewport.screenWidth / 2,
        viewport.screenHeight / 2,
      )

      viewport.resize(width, height, worldWidth, worldHeight)
      viewport.pivot.set(center.x, center.y)
      viewport.position.set(width / 2, height / 2)
      notifyMoved()
    },
    onMoved(callback) {
      callbacks.add(callback)

      return () => callbacks.delete(callback)
    },
    destroy() {
      callbacks.clear()
      viewport.off('moved', notifyMoved)
    },
  }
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
  interactionHandle = undefined

  const el = canvasHost.value
  const activeDriver = driver.value
  let ownedGpu: ExternalGpu | undefined
  try {
    if (!el) return
    // wipe the previous renderer's canvas (this node is canvas-only — the
    // Vue-rendered overlays live on siblings, so this stays safe)
    el.innerHTML = ''

    const [viewportModule, { pixi, HeatmapLayer }, metaRes, geoRes] = await Promise.all([
      activeDriver === 'viewport' ? import('pixi-viewport') : Promise.resolve(undefined),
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

    // frame the data, then clamp zoom relative to that framing
    const fitScale = 0.92 * Math.min(el.clientWidth / worldWidth, el.clientHeight / worldHeight)
    const camera = viewportModule
      ? createViewportCamera(
          viewportModule.Viewport,
          app,
          el,
          worldWidth,
          worldHeight,
          fitScale,
        )
      : createManualCamera({
          canvas: app.canvas,
          container: new pixi.Container(),
          screenWidth: el.clientWidth,
          screenHeight: el.clientHeight,
          initialScale: fitScale,
          minScale: fitScale * CAMERA_MIN_SCALE_RATIO,
          maxScale: fitScale * CAMERA_MAX_SCALE_RATIO,
        })

    if (activeDriver === 'manual') {
      app.stage.addChild(camera.container as never)
    }

    // base map and density share the selected camera container
    const tiles = createTileLayer(pixi, camera, origin)
    camera.container.addChild(tiles.container as never)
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

    // Auto optimization covers the full camera range and selects
    // high-precision direct splats at fixed accumulation scale 1.
    const heatmapMinZoom = fitScale * CAMERA_MIN_SCALE_RATIO
    const heatmapMaxZoom = fitScale * CAMERA_MAX_SCALE_RATIO
    const heatmap: HeatmapLayerLike = new HeatmapLayer({
      width: worldWidth,
      height: worldHeight,
      radius: 14,
      minZoom: heatmapMinZoom,
      maxZoom: heatmapMaxZoom,
      optimization: 'auto',
      minOpacity: 0.12,
    })
    if (!isDefaultHeatmapPalette(palette.value)) {
      heatmap.setGradient(createHeatmapGradient(palette.value))
    }
    heatmap.setRaw(points)
    ;(heatmap as never as { position: { set: (x: number, y: number) => void } }).position.set(
      -worldWidth / 2,
      -worldHeight / 2,
    )
    camera.container.addChild(heatmap as never)

    const rotateMap = (delta: number) => camera.rotate(delta)
    const Viewport = viewportModule?.Viewport

    // debug/e2e hook
    ;(window as unknown as { __hm?: unknown }).__hm = {
      app,
      heatmap,
      camera,
      viewport: camera.container,
      driver: activeDriver,
      pixi,
      Viewport,
      HeatmapLayer,
      rotate: rotateMap,
      zoomBounds: {
        min: heatmapMinZoom,
        max: heatmapMaxZoom,
      },
    }

    interactionHandle = {
      resize: (w, h) => camera.resize(w, h),
      setTiles: (style) => tiles.setStyle(style),
      setGradient: (gradient) => heatmap.setGradient(gradient),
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
        stats.zoom = Math.round((camera.scale / fitScale) * 100) / 100
        stats.rotation = Math.round((camera.rotation * 180) / Math.PI)
      }
    })
    const unbindTickerVisibility = bindTickerVisibility(el, app.ticker)

    loading.value = false

    cleanup = () => {
      unbindTickerVisibility()
      app.ticker.stop()
      tiles.destroy()
      camera.destroy()
      delete (window as unknown as { __hm?: unknown }).__hm
      // Keep Pixi's global resource pools alive for the other docs demos.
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

const { start: scheduleRebuild, stop: cancelRebuild } = useTimeoutFn(
  () => void rebuild(),
  200,
  { immediate: false },
)

function rotateInteraction(delta: number) {
  interactionHandle?.rotate(delta)
}

function applyPalette() {
  interactionHandle?.setGradient(createHeatmapGradient(palette.value))
}

function setPaletteColor(index: number, event: Event) {
  palette.value[index] = (event.target as HTMLInputElement).value
  applyPalette()
}

function randomizePalette() {
  palette.value = randomHeatmapPalette()
  applyPalette()
}

function resetPalette() {
  palette.value = [...DEFAULT_HEATMAP_PALETTE]
  applyPalette()
}

watch([backend, driver], scheduleRebuild)

watch([hostWidth, hostHeight], ([w, h]) => {
  if (w > 0 && h > 0) interactionHandle?.resize(w, h)
})

watch(
  () => colorMode.value,
  (mode) => interactionHandle?.setTiles(mode === 'dark' ? 'dark' : 'light'),
)

onMounted(() => void rebuild())

onBeforeUnmount(() => {
  cancelRebuild()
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
      <span><strong class="font-medium text-neutral-900 dark:text-neutral-100">{{ stats.frameMs.toFixed(2) }}</strong> ms update</span>
      <span>zoom <strong class="font-medium text-neutral-900 dark:text-neutral-100">{{ stats.zoom }}×</strong></span>
      <span>rotation <strong class="font-medium text-neutral-900 dark:text-neutral-100">{{ stats.rotation }}°</strong></span>
      <span class="hidden sm:inline"><strong class="font-medium text-neutral-900 dark:text-neutral-100">150k</strong> pickups</span>
      <span class="ml-auto uppercase">{{ backend }}</span>
    </div>

    <!-- controls -->
    <div
      class="flex flex-wrap items-center gap-3 border-t border-neutral-200 bg-neutral-50 px-4 py-3 text-sm dark:border-neutral-800 dark:bg-neutral-900/60"
    >
      <span class="text-xs font-medium text-neutral-500 dark:text-neutral-400">Driver</span>
      <div
        data-testid="interaction-driver"
        class="inline-flex rounded-lg border border-neutral-200 bg-white p-0.5 dark:border-neutral-700 dark:bg-neutral-950"
      >
        <button
          v-for="option in ([
            { value: 'manual', label: 'Manual' },
            { value: 'viewport', label: 'pixi-viewport' },
          ] as const)"
          :key="option.value"
          type="button"
          class="rounded-md px-3 py-1 text-xs font-medium transition-colors"
          :class="driver === option.value
            ? 'bg-neutral-900 text-white dark:bg-neutral-100 dark:text-neutral-900'
            : 'text-neutral-500 hover:text-neutral-900 dark:text-neutral-400 dark:hover:text-neutral-100'"
          :aria-pressed="driver === option.value"
          @click="driver = option.value"
        >
          {{ option.label }}
        </button>
      </div>
      <span class="ml-1 text-xs font-medium text-neutral-500 dark:text-neutral-400">Backend</span>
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
          @click="rotateInteraction(-Math.PI / 12)"
        >
          ⟲
        </button>
        <button
          type="button"
          class="rounded-md px-2.5 py-1 text-sm leading-none text-neutral-500 transition-colors hover:bg-neutral-100 hover:text-neutral-900 dark:text-neutral-400 dark:hover:bg-neutral-800 dark:hover:text-neutral-100"
          aria-label="Rotate map clockwise"
          title="Rotate clockwise"
          @click="rotateInteraction(Math.PI / 12)"
        >
          ⟳
        </button>
      </div>
    </div>
    <div
      data-testid="interaction-palette"
      class="flex flex-wrap items-center gap-3 border-t border-neutral-200 bg-neutral-50 px-4 py-3 text-sm dark:border-neutral-800 dark:bg-neutral-900/60"
    >
      <span class="text-xs font-medium text-neutral-500 dark:text-neutral-400">Palette</span>
      <div class="flex items-center gap-1.5">
        <label
          v-for="(color, index) in palette"
          :key="index"
          class="relative size-7 cursor-pointer rounded-md border border-black/10 shadow-sm outline-none ring-neutral-900 transition-transform hover:scale-105 focus-within:ring-2 focus-within:ring-offset-2 dark:border-white/20 dark:ring-neutral-100 dark:ring-offset-neutral-900"
          :style="{ backgroundColor: color }"
          :title="`${PALETTE_LABELS[index]} intensity · ${color}`"
        >
          <span class="sr-only">{{ PALETTE_LABELS[index] }} intensity color</span>
          <input
            type="color"
            class="absolute inset-0 size-full cursor-pointer opacity-0"
            :value="color"
            :aria-label="`${PALETTE_LABELS[index]} intensity color`"
            @input="setPaletteColor(index, $event)"
          >
        </label>
      </div>
      <div
        aria-hidden="true"
        class="h-2 min-w-24 flex-1 rounded-full border border-black/10 bg-white bg-origin-border bg-no-repeat dark:border-white/10 dark:bg-neutral-950"
        :style="{ backgroundImage: palettePreview }"
      />
      <button
        type="button"
        class="rounded-md border border-neutral-200 bg-white px-2.5 py-1 text-xs font-medium text-neutral-600 transition-colors hover:border-neutral-300 hover:text-neutral-950 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-neutral-900 focus-visible:ring-offset-2 dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-300 dark:hover:border-neutral-600 dark:hover:text-white dark:focus-visible:ring-neutral-100 dark:focus-visible:ring-offset-neutral-900"
        @click="randomizePalette"
      >
        Randomize
      </button>
      <button
        type="button"
        class="rounded-md px-2.5 py-1 text-xs font-medium text-neutral-500 transition-colors hover:bg-neutral-200 hover:text-neutral-950 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-neutral-900 focus-visible:ring-offset-2 disabled:cursor-default disabled:opacity-40 dark:text-neutral-400 dark:hover:bg-neutral-800 dark:hover:text-white dark:focus-visible:ring-neutral-100 dark:focus-visible:ring-offset-neutral-900"
        :disabled="paletteIsDefault"
        @click="resetPalette"
      >
        Default
      </button>
    </div>
  </div>
</template>
