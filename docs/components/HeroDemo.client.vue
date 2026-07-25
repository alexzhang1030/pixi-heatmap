<script setup lang="ts">
import type { HeatmapLayerLike } from '~/utils/heatmap-contract'

const host = ref<HTMLElement | null>(null)
const failed = ref(false)

let cleanup: (() => void) | undefined

onMounted(async () => {
  const el = host.value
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

    const heatmap: HeatmapLayerLike = new HeatmapLayer({
      width: el.clientWidth,
      height: el.clientHeight,
      radius: 42,
      decay: 0.045,
      maxIntensity: 'auto',
      resolution: 'adaptive',
    })
    app.stage.addChild(heatmap as never)

    const onPointerMove = (event: PointerEvent) => {
      const rect = el.getBoundingClientRect()
      const x = event.clientX - rect.left
      const y = event.clientY - rect.top
      heatmap.addPoint({ x, y, value: 1 })
      // a couple of satellite points make the blob feel soft
      heatmap.addPoint({ x: x + (Math.random() - 0.5) * 24, y: y + (Math.random() - 0.5) * 24, value: 0.4 })
    }
    el.addEventListener('pointermove', onPointerMove)

    const observer = new ResizeObserver(() => {
      heatmap.resize(el.clientWidth, el.clientHeight)
    })
    observer.observe(el)

    app.ticker.add(() => {
      heatmap.update(app.renderer)
    })

    cleanup = () => {
      observer.disconnect()
      el.removeEventListener('pointermove', onPointerMove)
      // NOTE: `true` would release pixi's global resource pools and crash the
      // playground demo's app — keep the release scoped to this renderer.
      app.destroy({ removeView: true }, { children: true })
    }
  } catch {
    failed.value = true
  }
})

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
        class="pointer-events-none absolute inset-0 flex items-center justify-center text-sm text-neutral-400 dark:text-neutral-500"
      >
        move your mouse
      </span>
    </div>
  </div>
</template>
