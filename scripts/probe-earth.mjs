import { openDocsPage } from './lib/browser.mjs'

const { browser, page } = await openDocsPage()
await page.waitForFunction(() => window.__earth && window.__earth.heatmap, { timeout: 60_000 })
await new Promise((r) => setTimeout(r, 4000))

const probe = await page.evaluate(() => {
  const hm = window.__earth.heatmap
  return {
    storeCount: hm._store?.count,
    maxIntensity: hm._maxIntensity,
    options: hm._options,
    resolutionScale: hm._resolutionScale,
    rtExists: !!hm._rt,
    rtSize: hm._rt ? [hm._rt.width, hm._rt.height] : null,
    format: hm._format,
    filterMax: hm._filter?.max,
    spriteSize: [hm._sprite?.width, hm._sprite?.height],
    spriteVisible: hm._sprite?.visible,
    layerVisible: hm.visible,
    layerAlpha: hm.alpha,
    spriteParent: !!hm._sprite?.parent,
    aggTail: hm._aggTailStart,
    pending: hm._pendingResults?.length,
    fullSplatNeeded: hm._fullSplatNeeded,
    workerFailed: hm._workerFailed,
    hasAggregator: !!hm._aggregator,
  }
})
console.log(JSON.stringify(probe, null, 1))
await browser.close()
