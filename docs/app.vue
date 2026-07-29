<script setup lang="ts">
const installCode = `npm i pixi-heatmap pixi.js`

const minimalCode = `import { Application } from 'pixi.js'
import { HeatmapLayer } from 'pixi-heatmap'

const app = new Application()
await app.init({ background: '#0b0e14', resizeTo: window })
document.body.appendChild(app.canvas)

const heatmap = new HeatmapLayer({
  width: app.screen.width,
  height: app.screen.height,
  radius: 40,
})

heatmap.setPoints([
  { x: 120, y: 80, value: 1 },
  { x: 300, y: 200, value: 0.6 },
  // ... up to 500k points
])

app.stage.addChild(heatmap)
app.ticker.add(() => heatmap.update(app.renderer))`

const optionsCode = `import { HeatmapLayer } from 'pixi-heatmap'
// ---cut---
const heatmap = new HeatmapLayer({
  width: 800,
  height: 600,
  radius: 25,                   // kernel radius in px
  minZoom: 0.5,                 // cap zoom-out kernel growth
  maxZoom: 16,                  // cap zoom-in kernel shrinkage
  gradient: {                   // color ramp stops
    0: '#2b83ba',
    0.5: '#abdda4',
    1: '#d7191c',
  },
  maxIntensity: 'auto',         // or a fixed number
  resolution: 'adaptive',       // or 0.5 / 1 for a fixed scale
  aggregation: true,            // pre-aggregate nearby points
  worker: 'auto',               // offload aggregation to a worker
  decay: 0,                     // > 0 fades old heat over time
  minOpacity: 0,                // floor for faint areas
})`

const dynamicCode = `import { Application } from 'pixi.js'
import { HeatmapLayer } from 'pixi-heatmap'

declare const app: Application
// ---cut---
const heatmap = new HeatmapLayer({
  width: app.screen.width,
  height: app.screen.height,
  decay: 0.04, // heat fades — perfect for trails
})

let cursor = { x: 0, y: 0 }
app.canvas.addEventListener('pointermove', (e) => {
  const rect = app.canvas.getBoundingClientRect()
  cursor = {
    x: ((e.clientX - rect.left) / rect.width) * app.screen.width,
    y: ((e.clientY - rect.top) / rect.height) * app.screen.height,
  }
})

app.ticker.add(() => {
  heatmap.addPoint({ x: cursor.x, y: cursor.y, value: 1 })
  heatmap.update(app.renderer) // dirty-gated: cheap when nothing changed
})`

const manualViewCode = `import type { Application } from 'pixi.js'
import { HeatmapLayer } from 'pixi-heatmap'

declare const app: Application
declare const heatmap: HeatmapLayer
// ---cut---
app.stage.addChild(heatmap)

let drag: { x: number; y: number } | undefined
app.canvas.addEventListener('pointerdown', (event) => {
  drag = { x: event.clientX, y: event.clientY }
})
app.canvas.addEventListener('pointermove', (event) => {
  if (!drag) return
  heatmap.moveBy(event.clientX - drag.x, event.clientY - drag.y)
  drag = { x: event.clientX, y: event.clientY }
})
window.addEventListener('pointerup', () => {
  drag = undefined
})

app.canvas.addEventListener('wheel', (event) => {
  if (!event.ctrlKey && !event.metaKey) return
  event.preventDefault()
  const rect = app.canvas.getBoundingClientRect()
  const x = ((event.clientX - rect.left) / rect.width) * app.screen.width
  const y = ((event.clientY - rect.top) / rect.height) * app.screen.height
  heatmap.zoomBy(Math.exp(-event.deltaY * 0.0015), x, y)
}, { passive: false })

heatmap.rotateBy(Math.PI / 12, app.screen.width / 2, app.screen.height / 2)
heatmap.setOpacity(0.75)`

const viewportCode = `import { Application } from 'pixi.js'
import { HeatmapLayer } from 'pixi-heatmap'

declare const app: Application
declare const worldPoints: { x: number; y: number; value?: number }[]
// WebGPU high precision requires float32-blendable + float32-filterable
// on the device passed to Application.init().
// ---cut---
import { Viewport } from 'pixi-viewport'
const WORLD_SCALE = 1 / 50 // 1 world unit = 50 projected meters
const worldWidth = 41_000 * WORLD_SCALE
const worldHeight = 40_000 * WORLD_SCALE
const viewport = new Viewport({
  screenWidth: app.screen.width,
  screenHeight: app.screen.height,
  worldWidth,
  worldHeight,
  passiveWheel: false, // let the map own ctrl+scroll, page keeps plain scroll
  events: app.renderer.events,
})
app.stage.addChild(viewport)
viewport
  .drag({ mouseButtons: 'middle' }) // touch pan still works
  .pinch()
  .wheel({ keyToPress: ['ControlLeft', 'MetaLeft'], trackpadPinch: true })
  .clampZoom({ minScale: 0.5, maxScale: 80 })

// Keep the shared world in a GPU-friendly texture range.
const scaledPoints = worldPoints.map((point) => ({
  x: point.x * WORLD_SCALE,
  y: point.y * WORLD_SCALE,
  value: point.value,
}))
const heatmap = new HeatmapLayer({
  width: worldWidth,
  height: worldHeight,
  radius: 22,
  minZoom: 1,
  maxZoom: 20,
  aggregation: false, // exact field stays stable through rapid zoom reversals
  accumulationPrecision: 'high',
  gradient: {
    0: 'transparent',
    0.004: 'blue',
    0.016: 'cyan',
    0.178: 'yellow',
    1: 'red',
  },
  minOpacity: 0.12,
  resolution: 1, // fixed scale keeps repeated zoom levels pixel-identical
})
heatmap.setPoints(scaledPoints)
viewport.addChild(heatmap)

// The layer follows pan, zoom and rotation through its worldTransform.
app.ticker.add(() => heatmap.update(app.renderer))`

const realworldCode = `import { Application, Container } from 'pixi.js'
import { HeatmapLayer } from 'pixi-heatmap'

const host = document.querySelector<HTMLElement>('#heatmap')!
const app = new Application()
await app.init({ resizeTo: host, backgroundAlpha: 0 })
host.appendChild(app.canvas)

const scene = new Container()
app.stage.addChild(scene)

// NYC taxi pickups: 150k little-endian f32 triples (nx, ny, value) in [0, 1],
// pre-projected with a cos(latitude) aspect fix — see scripts/build-datasets.py
// ---cut---
const [buf, meta] = await Promise.all([
  fetch('/data/nyc-taxi.bin').then((r) => r.arrayBuffer()),
  fetch('/data/nyc-taxi.json').then((r) => r.json() as Promise<{ aspect: [number, number] }>),
])
const raw = new Float32Array(buf)
const points = new Float32Array(raw.length)
const world = { width: host.clientWidth, height: host.clientHeight }
const [aspectWidth, aspectHeight] = meta.aspect
const scale = Math.min(world.width / aspectWidth, world.height / aspectHeight)
const offsetX = (world.width - aspectWidth * scale) / 2
const offsetY = (world.height - aspectHeight * scale) / 2

for (let i = 0; i < raw.length; i += 3) {
  points[i] = offsetX + raw[i]! * aspectWidth * scale
  points[i + 1] = offsetY + raw[i + 1]! * aspectHeight * scale
  points[i + 2] = raw[i + 2]!
}

const heatmap = new HeatmapLayer({
  width: world.width,
  height: world.height,
  radius: 13,
  minZoom: 0.5,
  maxZoom: 2,
  minOpacity: 0.08,
  maxIntensity: 'auto',
  resolution: 'adaptive',
  worker: true,
})
heatmap.setRaw(points) // 150k points, one typed-array upload
scene.addChild(heatmap)

function setDisplayZoom(zoom: 0.35 | 1 | 3) {
  scene.pivot.set(world.width / 2, world.height / 2)
  scene.position.set(world.width / 2, world.height / 2)
  scene.scale.set(zoom)
}

setDisplayZoom(1)
app.ticker.add(() => heatmap.update(app.renderer))`
</script>

<template>
  <div class="min-h-screen">
    <!-- header -->
    <header class="border-b border-neutral-200 dark:border-neutral-800">
      <div class="mx-auto flex h-14 max-w-3xl items-center gap-3 px-6">
        <img src="/icon.png" alt="pixi-heatmap logo" class="size-6 rounded-md">
        <span class="whitespace-nowrap font-mono text-sm font-medium text-neutral-900 dark:text-neutral-100">pixi-heatmap</span>
        <span class="rounded-full border border-neutral-200 px-2 py-0.5 font-mono text-[11px] text-neutral-500 dark:border-neutral-700 dark:text-neutral-400">
          v0.3.0
        </span>
        <nav class="ml-auto flex items-center gap-1 text-sm text-neutral-500 dark:text-neutral-400">
          <a href="#usage" class="hidden rounded-md px-2.5 py-1.5 transition-colors hover:bg-neutral-100 hover:text-neutral-900 sm:block dark:hover:bg-neutral-800 dark:hover:text-neutral-100">Usage</a>
          <a href="#playground" class="hidden rounded-md px-2.5 py-1.5 transition-colors hover:bg-neutral-100 hover:text-neutral-900 sm:block dark:hover:bg-neutral-800 dark:hover:text-neutral-100">Playground</a>
          <a href="#viewport" class="hidden rounded-md px-2.5 py-1.5 transition-colors hover:bg-neutral-100 hover:text-neutral-900 sm:block dark:hover:bg-neutral-800 dark:hover:text-neutral-100">Viewport</a>
          <a href="#examples" class="hidden rounded-md px-2.5 py-1.5 transition-colors hover:bg-neutral-100 hover:text-neutral-900 sm:block dark:hover:bg-neutral-800 dark:hover:text-neutral-100">Examples</a>
          <a href="#api" class="hidden rounded-md px-2.5 py-1.5 transition-colors hover:bg-neutral-100 hover:text-neutral-900 sm:block dark:hover:bg-neutral-800 dark:hover:text-neutral-100">API</a>
          <a
            href="https://github.com/alexzhang1030/pixi-heatmap"
            target="_blank"
            rel="noopener"
            class="hidden rounded-md px-2.5 py-1.5 transition-colors hover:bg-neutral-100 hover:text-neutral-900 sm:block dark:hover:bg-neutral-800 dark:hover:text-neutral-100"
          >GitHub</a>
          <ThemeToggle />
        </nav>
      </div>
    </header>

    <main class="mx-auto max-w-3xl px-6 pb-24">
      <!-- hero -->
      <section class="pt-16 pb-12 sm:pt-24">
        <h1 class="text-3xl font-semibold tracking-tight text-neutral-900 sm:text-4xl dark:text-neutral-50">
          pixi-heatmap
        </h1>
        <p class="mt-3 text-lg leading-relaxed text-neutral-500 dark:text-neutral-400">
          Smooth GPU heatmaps for PixiJS v8 — one code path for WebGL + WebGPU, from static datasets to billion-point streams.
        </p>
        <div class="mt-8">
          <ClientOnly>
            <HeroDemo />
          </ClientOnly>
        </div>
      </section>

      <!-- installation -->
      <section id="installation" class="scroll-mt-20 py-8">
        <h2 class="text-xl font-semibold tracking-tight text-neutral-900 dark:text-neutral-50">Installation</h2>
        <div class="mt-4">
          <CodeBlock :code="installCode" lang="bash" />
        </div>
      </section>

      <!-- usage -->
      <section id="usage" class="scroll-mt-20 py-8">
        <h2 class="text-xl font-semibold tracking-tight text-neutral-900 dark:text-neutral-50">Usage</h2>
        <p class="mt-3 text-sm leading-relaxed text-neutral-600 dark:text-neutral-400">
          Create a <code class="rounded bg-neutral-100 px-1 py-0.5 font-mono text-[13px] dark:bg-neutral-800">HeatmapLayer</code>,
          feed it points, add it to the stage, and call
          <code class="rounded bg-neutral-100 px-1 py-0.5 font-mono text-[13px] dark:bg-neutral-800">update(renderer)</code>
          every frame — it's dirty-gated, so unchanged frames cost nothing.
        </p>
        <div class="mt-4">
          <CodeBlock :code="minimalCode" lang="ts" twoslash />
        </div>

        <h3 class="mt-10 text-base font-semibold text-neutral-900 dark:text-neutral-100">Options</h3>
        <p class="mt-2 text-sm leading-relaxed text-neutral-600 dark:text-neutral-400">
          Everything is optional except <code class="rounded bg-neutral-100 px-1 py-0.5 font-mono text-[13px] dark:bg-neutral-800">width</code> and
          <code class="rounded bg-neutral-100 px-1 py-0.5 font-mono text-[13px] dark:bg-neutral-800">height</code>.
        </p>
        <div class="mt-4">
          <CodeBlock :code="optionsCode" lang="ts" twoslash />
        </div>

        <h3 class="mt-10 text-base font-semibold text-neutral-900 dark:text-neutral-100">Dynamic updates</h3>
        <p class="mt-2 text-sm leading-relaxed text-neutral-600 dark:text-neutral-400">
          Stream points in over time — with <code class="rounded bg-neutral-100 px-1 py-0.5 font-mono text-[13px] dark:bg-neutral-800">decay</code>
          the heat fades, which is ideal for cursor trails and live data.
        </p>
        <div class="mt-4">
          <CodeBlock :code="dynamicCode" lang="ts" twoslash />
        </div>
      </section>

      <!-- playground -->
      <section id="playground" class="scroll-mt-20 py-8">
        <h2 class="text-xl font-semibold tracking-tight text-neutral-900 dark:text-neutral-50">Playground</h2>
        <p class="mt-3 mb-4 text-sm leading-relaxed text-neutral-600 dark:text-neutral-400">
          Benchmark the live build: switch renderer backends, scale the NYC dataset from 1k to 150k points,
          and toggle the worker, aggregation, and adaptive-resolution pipeline stages.
        </p>
        <ClientOnly>
          <PlaygroundDemo />
        </ClientOnly>
        <h3 class="mt-8 text-base font-semibold text-neutral-900 dark:text-neutral-100">Built-in view controls</h3>
        <p class="mt-2 text-sm leading-relaxed text-neutral-600 dark:text-neutral-400">
          The playground uses the layer directly on <code class="rounded bg-neutral-100 px-1 py-0.5 font-mono text-[13px] dark:bg-neutral-800">app.stage</code>.
          Parent-space anchors keep the point under the cursor stable during zoom and rotation, providing a compact interaction path for scenes that use Pixi alone.
        </p>
        <div class="mt-4">
          <CodeBlock :code="manualViewCode" lang="ts" twoslash />
        </div>
      </section>

      <!-- pixi-viewport -->
      <section id="viewport" class="scroll-mt-20 py-8">
        <h2 class="text-xl font-semibold tracking-tight text-neutral-900 dark:text-neutral-50">pixi-viewport</h2>
        <p class="mt-3 text-sm leading-relaxed text-neutral-600 dark:text-neutral-400">
          Drop the layer into a
          <a href="https://github.com/davidfig/pixi-viewport" target="_blank" rel="noopener" class="underline decoration-neutral-300 underline-offset-2 hover:text-neutral-900 dark:decoration-neutral-600 dark:hover:text-neutral-100">pixi-viewport</a>
          and it follows pan, zoom and rotation with zero configuration — the layer tracks its own
          <code class="rounded bg-neutral-100 px-1 py-0.5 font-mono text-[13px] dark:bg-neutral-800">worldTransform</code>,
          so no <code class="rounded bg-neutral-100 px-1 py-0.5 font-mono text-[13px] dark:bg-neutral-800">setZoom()</code>
          calls or event wiring are needed. Below, 150k NYC taxi pickups over a live tile map:
          <kbd class="rounded border border-neutral-300 px-1 font-mono text-[11px] dark:border-neutral-700">⌘/Ctrl</kbd> + scroll
          to zoom, middle-drag to pan (touch: drag and pinch).
        </p>
        <div class="mt-4">
          <ClientOnly>
            <ViewportDemo />
          </ClientOnly>
        </div>
        <div class="mt-4">
          <CodeBlock :code="viewportCode" lang="ts" twoslash />
        </div>
      </section>

      <!-- real-world examples -->
      <section id="examples" class="scroll-mt-20 py-8">
        <h2 class="text-xl font-semibold tracking-tight text-neutral-900 dark:text-neutral-50">Real-world data</h2>
        <p class="mt-3 text-sm leading-relaxed text-neutral-600 dark:text-neutral-400">
          Trip records, check-in logs, and POI extracts all reduce to
          <code class="rounded bg-neutral-100 px-1 py-0.5 font-mono text-[13px] dark:bg-neutral-800">{ x, y, value }</code>.
          The three zoom presets cross the configured 0.5×–2× kernel-compensation range, and the stats
          row reports both the view scale and effective kernel zoom:
        </p>
        <div class="mt-4">
          <ClientOnly>
            <RealWorldDemo />
          </ClientOnly>
        </div>
        <div class="mt-4">
          <CodeBlock :code="realworldCode" lang="ts" twoslash />
        </div>
      </section>

      <!-- streaming stress test -->
      <section id="stress" class="scroll-mt-20 py-8">
        <h2 class="text-xl font-semibold tracking-tight text-neutral-900 dark:text-neutral-50">One billion points</h2>
        <p class="mt-3 text-sm leading-relaxed text-neutral-600 dark:text-neutral-400">
          Streaming stress test: raw points are sampled from NASA Black Marble night-lights density,
          binned client-side into 0.5° cells, and re-fed to the layer as weighted points continuously —
          the GPU sees O(cells), while ingestion runs at up to 1M points/frame until the counter
          hits one billion. Pick a rate and watch it climb.
        </p>
        <div class="mt-4">
          <ClientOnly>
            <EarthDemo />
          </ClientOnly>
        </div>
      </section>

      <!-- api reference -->
      <section id="api" class="scroll-mt-20 py-8">
        <h2 class="text-xl font-semibold tracking-tight text-neutral-900 dark:text-neutral-50">API Reference</h2>

        <h3 class="mt-8 font-mono text-sm font-semibold text-neutral-900 dark:text-neutral-100">HeatmapLayerOptions</h3>
        <div class="mt-2 divide-y divide-neutral-100 dark:divide-neutral-800/70">
          <ApiEntry name="width" type="number">Width of the heatmap in pixels. Required.</ApiEntry>
          <ApiEntry name="height" type="number">Height of the heatmap in pixels. Required.</ApiEntry>
          <ApiEntry name="radius" type="number" default-value="25">Kernel radius of each point, in pixels.</ApiEntry>
          <ApiEntry name="minZoom" type="number">
            Lower bound for the effective zoom used by kernel compensation and radius-derived aggregation.
          </ApiEntry>
          <ApiEntry name="maxZoom" type="number">
            Upper bound for the effective zoom used by kernel compensation and radius-derived aggregation.
          </ApiEntry>
          <ApiEntry name="gradient" type="Record<number, string>" default-value="blue → red ramp">
            Color ramp stops as offset → color, from 0 (cold) to 1 (hot).
          </ApiEntry>
          <ApiEntry name="maxIntensity" type="number | 'auto'" default-value="10">
            Intensity mapped to the top of the ramp; <code class="font-mono text-[13px]">'auto'</code> fits it to the data.
          </ApiEntry>
          <ApiEntry name="accumulationPrecision" type="'balanced' | 'high'" default-value="'balanced'">
            Prefer 32-bit float accumulation on devices with float blending and linear filtering, or use the balanced half-float path.
          </ApiEntry>
          <ApiEntry name="resolution" type="number | 'adaptive'" default-value="'adaptive'">
            Accumulation buffer scale; <code class="font-mono text-[13px]">'adaptive'</code> lowers it under load to hold frame rate.
          </ApiEntry>
          <ApiEntry name="aggregation" type="boolean" default-value="true">
            Keep smaller radius-following datasets as raw splats, then use a continuous bilinear grid under larger loads.
          </ApiEntry>
          <ApiEntry name="aggregationCellSize" type="number" default-value="radius / 4">
            Use fixed weighted-centroid bins at this local-pixel cell size.
          </ApiEntry>
          <ApiEntry name="worker" type="boolean | 'auto'" default-value="'auto'">
            Offload aggregation to a Web Worker; <code class="font-mono text-[13px]">'auto'</code> uses one when the browser supports it.
          </ApiEntry>
          <ApiEntry name="decay" type="number" default-value="0">
            Per-frame heat decay; values above 0 fade old heat over time.
          </ApiEntry>
          <ApiEntry name="aggregationMode" type="'sum'" default-value="'sum'">
            Combine overlapping point values by summation.
          </ApiEntry>
          <ApiEntry name="minOpacity" type="number" default-value="0">
            Opacity floor for faint areas, so sparse data stays visible.
          </ApiEntry>
        </div>

        <h3 class="mt-10 font-mono text-sm font-semibold text-neutral-900 dark:text-neutral-100">Methods</h3>
        <div class="mt-2 divide-y divide-neutral-100 dark:divide-neutral-800/70">
          <ApiEntry name="setPoints(points)" type="(points: HeatmapPoint[]) => void">
            Replace the dataset; each point is <code class="font-mono text-[13px]">{ x, y, value? }</code>
            with finite coordinates and a finite, non-negative value.
          </ApiEntry>
          <ApiEntry name="setRaw(points, count?)" type="(points: Float32Array, count?: number) => void">
            Replace the dataset from interleaved <code class="font-mono text-[13px]">(x, y, weight)</code>
            triples using finite coordinates and finite, non-negative weights; this path keeps binary and streaming inputs allocation-light.
          </ApiEntry>
          <ApiEntry name="addPoint(point)" type="(point: HeatmapPoint) => void">
            Append a single point without replacing the dataset.
          </ApiEntry>
          <ApiEntry name="clear()" type="() => void">Remove all points.</ApiEntry>
          <ApiEntry name="moveTo(x, y) / moveBy(dx, dy)" type="(...values: number[]) => void">
            Set or offset the layer position in parent coordinates.
          </ApiEntry>
          <ApiEntry name="zoomTo(scale, x?, y?) / zoomBy(factor, x?, y?)" type="(...values: number[]) => void">
            Set or multiply display scale while keeping the optional parent-space anchor fixed.
          </ApiEntry>
          <ApiEntry name="rotateTo(radians, x?, y?) / rotateBy(delta, x?, y?)" type="(...values: number[]) => void">
            Set or add rotation while keeping the optional parent-space anchor fixed.
          </ApiEntry>
          <ApiEntry name="setOpacity(opacity)" type="(opacity: number) => void">
            Set the display alpha from 0 to 1.
          </ApiEntry>
          <ApiEntry name="setZoom(zoom)" type="(zoom: number) => void">
            Pin the kernel scaling manually and stop following ancestor transforms. By default the layer
            auto-tracks its <code class="font-mono text-[13px]">worldTransform</code> scale, which keeps
            on-screen density stable inside scaled parents such as pixi-viewport. Configured
            <code class="font-mono text-[13px]">minZoom</code> and
            <code class="font-mono text-[13px]">maxZoom</code> clamp this effective value while display transforms keep scaling.
          </ApiEntry>
          <ApiEntry name="resumeAutoZoom()" type="() => void">
            Re-enable worldTransform tracking after a manual <code class="font-mono text-[13px]">setZoom()</code>.
          </ApiEntry>
          <ApiEntry name="resize(width, height)" type="(width: number, height: number) => void">
            Resize the accumulation buffers.
          </ApiEntry>
          <ApiEntry name="update(renderer)" type="(renderer: Renderer) => void">
            Flush pending changes to the GPU; dirty-gated, call every frame.
          </ApiEntry>
          <ApiEntry name="destroy()" type="() => void">Release all GPU resources.</ApiEntry>
        </div>
      </section>

      <!-- credits -->
      <section class="border-t border-neutral-200 py-8 dark:border-neutral-800">
        <h2 class="text-xl font-semibold tracking-tight text-neutral-900 dark:text-neutral-50">Credits</h2>
        <p class="mt-3 text-sm leading-relaxed text-neutral-600 dark:text-neutral-400">
          Built on <a href="https://pixijs.com" target="_blank" rel="noopener" class="underline decoration-neutral-300 underline-offset-2 hover:text-neutral-900 dark:decoration-neutral-600 dark:hover:text-neutral-100">PixiJS</a>.
          The accumulation-and-ramp pipeline borrows techniques from the
          <a href="https://github.com/mapbox/mapbox-gl-js" target="_blank" rel="noopener" class="underline decoration-neutral-300 underline-offset-2 hover:text-neutral-900 dark:decoration-neutral-600 dark:hover:text-neutral-100">mapbox-gl</a>
          and
          <a href="https://github.com/visgl/deck.gl" target="_blank" rel="noopener" class="underline decoration-neutral-300 underline-offset-2 hover:text-neutral-900 dark:decoration-neutral-600 dark:hover:text-neutral-100">deck.gl</a>
          heatmap layers.
        </p>
      </section>
    </main>
  </div>
</template>
