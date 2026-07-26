<script setup lang="ts">
import type { HeatmapLayerLike } from '~/utils/heatmap-contract'

const host = ref<HTMLElement | null>(null)
const failed = ref(false)
const interacted = ref(false)
const worker = ref(true)

let cleanup: (() => void) | undefined
let rebuilding = false
let pendingRebuild = false

async function rebuild() {
  if (rebuilding) {
    pendingRebuild = true
    return
  }
  rebuilding = true
  failed.value = false
  cleanup?.()
  cleanup = undefined
  const el = host.value
  if (!el) {
    rebuilding = false
    return
  }
  const workerEnabled = worker.value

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

    const heatmap: HeatmapLayerLike = new HeatmapLayer({
      width: el.clientWidth,
      height: el.clientHeight,
      radius: 42,
      decay: 0.008,
      // fixed max so color maps to absolute heat: a dwell spot climbs the
      // ramp blue → red over a couple of seconds instead of snapping red
      maxIntensity: 5,
      minOpacity: 0.15,
      resolution: 'adaptive',
      worker: workerEnabled,
    })
    app.stage.addChild(heatmap as never)
    ;(window as unknown as { __hero?: unknown }).__hero = { app, heatmap }

    // Moving the cursor leaves a faint fading trail; dwelling in one spot
    // keeps feeding a little heat every frame, so it slowly turns red.
    let cursor: { x: number; y: number } | null = null
    const onPointerMove = (event: PointerEvent) => {
      const rect = el.getBoundingClientRect()
      interacted.value = true
      cursor = { x: event.clientX - rect.left, y: event.clientY - rect.top }
    }
    // leaving the area stops the feed — don't keep heating the last position
    const onPointerLeave = () => {
      cursor = null
    }
    el.addEventListener('pointermove', onPointerMove)
    el.addEventListener('pointerleave', onPointerLeave)

    const observer = new ResizeObserver(() => {
      heatmap.resize(el.clientWidth, el.clientHeight)
    })
    observer.observe(el)

    let time = 0
    let scripted = { x: el.clientWidth / 2, y: el.clientHeight / 2 }
    app.ticker.add((ticker) => {
      time += ticker.deltaMS

      let p = cursor
      if (!interacted.value) {
        // scripted stand-in until the first real pointer move: wander for a
        // while, then dwell so visitors see the hotspot build on its own
        const t = time / 1000
        const dwell = t % 7 > 4
        if (!dwell) {
          scripted = {
            x: el.clientWidth * (0.5 + 0.38 * Math.sin(t * 1.3)),
            y: el.clientHeight * (0.5 + 0.38 * Math.sin(t * 1.9)),
          }
        }
        p = scripted
      }

      if (p) {
        heatmap.addPoint({ x: p.x, y: p.y, value: 0.08 })
        // a satellite point makes the blob feel soft
        heatmap.addPoint({ x: p.x + (Math.random() - 0.5) * 24, y: p.y + (Math.random() - 0.5) * 24, value: 0.03 })
      }
      heatmap.update(app.renderer)
    })

    cleanup = () => {
      observer.disconnect()
      el.removeEventListener('pointermove', onPointerMove)
      el.removeEventListener('pointerleave', onPointerLeave)
      delete (window as unknown as { __hero?: unknown }).__hero
      // NOTE: `true` would release pixi's global resource pools and crash the
      // playground demo's app — keep the release scoped to this renderer.
      app.destroy({ removeView: true }, { children: true })
    }
  } catch {
    failed.value = true
  } finally {
    rebuilding = false
    if (pendingRebuild) {
      pendingRebuild = false
      void rebuild()
    }
  }
}

watch(worker, () => void rebuild())

onMounted(() => void rebuild())

onBeforeUnmount(() => {
  cleanup?.()
})
</script>

<template>
  <div>
    <div
      ref="host"
      class="relative h-72 touch-none overflow-hidden rounded-xl border border-neutral-200 bg-neutral-50 dark:border-neutral-800 dark:bg-neutral-900 sm:h-80"
    >
      <div
        v-if="failed"
        class="absolute inset-0 flex items-center justify-center bg-gradient-to-br from-sky-200 via-lime-100 to-rose-200 dark:from-sky-900 dark:via-lime-950 dark:to-rose-900"
      >
        <span class="text-sm text-neutral-500 dark:text-neutral-400">
          Run <code class="font-mono">pnpm build</code> at the repo root to enable the live demo.
        </span>
      </div>
      <span
        v-else
        class="pointer-events-none absolute inset-0 flex items-center justify-center text-sm text-neutral-400 transition-opacity duration-700 dark:text-neutral-500"
        :class="{ 'opacity-0': interacted }"
      >
        move your mouse — linger and watch it turn red
      </span>
      <label
        v-if="!failed"
        class="absolute right-3 top-3 z-10 flex cursor-pointer items-center gap-2 rounded-md border border-neutral-200 bg-white/85 px-2 py-1 text-xs font-medium text-neutral-600 shadow-sm backdrop-blur dark:border-neutral-700 dark:bg-neutral-950/85 dark:text-neutral-300"
      >
        <input v-model="worker" type="checkbox" class="size-3.5 accent-neutral-900 dark:accent-neutral-100">
        Worker
      </label>
    </div>
  </div>
</template>
