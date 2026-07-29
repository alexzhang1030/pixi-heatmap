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
  optimization: 'auto',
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
  optimization: 'auto',         // coordinate quality and throughput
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
  pointStorage: 'retained',     // or 'aggregate' for bounded append fields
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

type InteractionDriver = 'manual' | 'viewport'

const interactionDriver = ref<InteractionDriver>('viewport')

const manualInteractionCode = `import { Application } from 'pixi.js'
import { HeatmapLayer } from 'pixi-heatmap'

declare const app: Application
declare const worldPoints: { x: number; y: number; value?: number }[]
// ---cut---
const heatmap = new HeatmapLayer({
  width: app.screen.width,
  height: app.screen.height,
  radius: 22,
  minZoom: 0.5,
  maxZoom: 20,
  optimization: 'auto',
})
heatmap.setPoints(worldPoints)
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
  const bounds = app.canvas.getBoundingClientRect()
  const x = ((event.clientX - bounds.left) / bounds.width) * app.screen.width
  const y = ((event.clientY - bounds.top) / bounds.height) * app.screen.height
  heatmap.zoomBy(Math.exp(-event.deltaY * 0.0015), x, y)
}, { passive: false })

export const rotate = (radians: number) =>
  heatmap.rotateBy(radians, app.screen.width / 2, app.screen.height / 2)

app.ticker.add(() => heatmap.update(app.renderer))`

const viewportInteractionCode = `import { Application } from 'pixi.js'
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
const minZoom = 0.5
const maxZoom = 80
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
  .clampZoom({ minScale: minZoom, maxScale: maxZoom })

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
  minZoom,
  maxZoom,
  optimization: 'auto',
  minOpacity: 0.12,
})
heatmap.setPoints(scaledPoints)
viewport.addChild(heatmap)

// The layer follows pan, zoom and rotation through its worldTransform.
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
          <a href="#interaction" class="hidden rounded-md px-2.5 py-1.5 transition-colors hover:bg-neutral-100 hover:text-neutral-900 sm:block dark:hover:bg-neutral-800 dark:hover:text-neutral-100">Interaction</a>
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
          Smooth GPU heatmaps for PixiJS v8 — one code path for WebGL + WebGPU, from static datasets to extreme streaming workloads.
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

      <!-- interaction drivers -->
      <section id="interaction" class="scroll-mt-20 py-8">
        <h2 class="text-xl font-semibold tracking-tight text-neutral-900 dark:text-neutral-50">Interaction</h2>
        <p class="mt-3 text-sm leading-relaxed text-neutral-600 dark:text-neutral-400">
          Choose direct Pixi transforms in Manual mode or
          <a href="https://github.com/davidfig/pixi-viewport" target="_blank" rel="noopener" class="underline decoration-neutral-300 underline-offset-2 hover:text-neutral-900 dark:decoration-neutral-600 dark:hover:text-neutral-100">pixi-viewport</a>
          as the camera driver. Both paths render the same 150k NYC taxi pickups and preserve the same
          screen-stable heat field across pan, zoom, and rotation:
          <kbd class="rounded border border-neutral-300 px-1 font-mono text-[11px] dark:border-neutral-700">⌘/Ctrl</kbd> + scroll
          to zoom, middle-drag to pan (touch: drag and pinch). The palette controls start from the library default,
          update its four visible color stops live, and generate perceptually spaced random palettes.
        </p>
        <div class="mt-4">
          <ClientOnly>
            <InteractionDemo v-model:driver="interactionDriver" />
          </ClientOnly>
        </div>
        <h3 class="mt-8 text-base font-semibold text-neutral-900 dark:text-neutral-100">
          {{ interactionDriver === 'manual' ? 'Manual driver code' : 'pixi-viewport driver code' }}
        </h3>
        <div data-testid="interaction-code" class="mt-3">
          <div v-show="interactionDriver === 'manual'" :data-active="interactionDriver === 'manual'">
            <CodeBlock :code="manualInteractionCode" lang="ts" twoslash />
          </div>
          <div v-show="interactionDriver === 'viewport'" :data-active="interactionDriver === 'viewport'">
            <CodeBlock :code="viewportInteractionCode" lang="ts" twoslash />
          </div>
        </div>
      </section>

      <!-- interactive capacity benchmark -->
      <section id="capacity" class="scroll-mt-20 py-8">
        <h2 class="text-xl font-semibold tracking-tight text-neutral-900 dark:text-neutral-50">Interactive capacity benchmark</h2>
        <p class="mt-3 text-sm leading-relaxed text-neutral-600 dark:text-neutral-400">
          The two probes separate direct source fidelity from bounded-memory density scale.
        </p>
        <h3 class="mt-6 text-base font-semibold text-neutral-900 dark:text-neutral-100">Direct retained points</h3>
        <p class="mt-2 text-sm leading-relaxed text-neutral-600 dark:text-neutral-400">
          Each selected point is one stored value-1 source record and one direct GPU splat.
          Static mode prepares the complete field through bulk
          <code class="rounded bg-neutral-100 px-1 py-0.5 font-mono text-[13px] dark:bg-neutral-800">addPoints()</code>
          batches. Dynamic mode regenerates and replaces every source point each frame through
          <code class="rounded bg-neutral-100 px-1 py-0.5 font-mono text-[13px] dark:bg-neutral-800">setRaw()</code>.
          Auto camera continuously sweeps zoom and pan; Manual camera accepts ⌘/Ctrl + scroll and middle-drag.
          The benchmark reports source count, GPU splats, frame percentiles, dropped frames, and each CPU phase.
        </p>
        <div class="mt-4">
          <ClientOnly>
            <InteractiveCapacityDemo />
          </ClientOnly>
        </div>
        <h3 class="mt-8 text-base font-semibold text-neutral-900 dark:text-neutral-100">Actual-record aggregate scale</h3>
        <p class="mt-2 text-sm leading-relaxed text-neutral-600 dark:text-neutral-400">
          This probe feeds every value-1 record through
          <code class="rounded bg-neutral-100 px-1 py-0.5 font-mono text-[13px] dark:bg-neutral-800">addPoints()</code>
          and folds its contribution into a fixed 2px grid. Select 1M, 100M, or 1B; preparation progress and ETA describe the actual work completed. The retained field then runs the same continuous camera trace.
        </p>
        <div class="mt-4">
          <ClientOnly>
            <AggregateCapacityDemo />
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
          <ApiEntry name="optimization" type="'manual' | 'auto'" default-value="'manual'">
            Coordinate precision, normalization, tone mapping, aggregation, Worker use, and resolution from camera range, data size, device capacity, transform activity, and frame time. Explicit options remain authoritative.
          </ApiEntry>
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
            Intensity mapped to the top of the ramp; auto optimization supplies <code class="font-mono text-[13px]">'auto'</code>.
          </ApiEntry>
          <ApiEntry name="toneMapping" type="'linear' | 'adaptive'" default-value="'linear'">
            Transfer normalized density into the gradient. Auto optimization supplies adaptive peak compression so weak positive density stays visible.
          </ApiEntry>
          <ApiEntry name="accumulationPrecision" type="'balanced' | 'high'" default-value="'balanced'">
            Auto optimization supplies high precision; capable devices use 32-bit float accumulation.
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
          <ApiEntry name="pointStorage" type="'retained' | 'aggregate'" default-value="'retained'">
            Retain every source record, or incrementally fold append batches into a fixed Cloud-in-Cell grid whose memory depends on fixed layer bounds and aggregation cell size.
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
        <p class="mt-2 text-sm leading-6 text-neutral-600 dark:text-neutral-400">
          <code class="font-mono text-[13px]">optimizationProfile</code> exposes the current heuristic and effective option decisions.
          A bounded zoom span of at least 8× with up to 160,000 active points on a desktop-sized instance chunk selects direct splats at fixed full resolution. Other sources use radius-following aggregation and adaptive resolution.
          The profile also reports the active tone-mapping exponent.
        </p>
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
          <ApiEntry name="addPoints(points, count?)" type="(points: HeatmapPoint[] | Float32Array, count?: number) => void">
            Append an object array or interleaved typed batch in one call. Aggregate point storage folds the batch into its persistent field during ingestion.
          </ApiEntry>
          <ApiEntry name="pointCount / totalWeight / renderPointCount" type="number">
            Read the accepted representative count, summed contribution weight, and retained GPU splat count.
          </ApiEntry>
          <ApiEntry name="aggregateStorageBytes" type="number | null">
            Read fixed-grid CPU storage in aggregate mode; retained mode reports null.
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
            Resize retained-source layers and their accumulation buffers. Aggregate point storage uses fixed dimensions and a new layer for a different size.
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
