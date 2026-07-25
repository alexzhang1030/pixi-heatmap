import type { HeatmapLayerCtor } from '~/utils/heatmap-contract'

/**
 * Dynamically loads pixi.js + pixi-heatmap (client-only, code-split out of
 * the initial bundle) and hands the constructors to the caller.
 */
export async function loadPixiHeatmap() {
  const [pixi, mod] = await Promise.all([import('pixi.js'), import('pixi-heatmap')])
  const HeatmapLayer = (mod as { HeatmapLayer?: HeatmapLayerCtor }).HeatmapLayer
  if (!HeatmapLayer) {
    // The workspace library may not be built yet (`pnpm build` at repo root).
    throw new Error('pixi-heatmap build not available')
  }
  return { pixi, HeatmapLayer }
}
