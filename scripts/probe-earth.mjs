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
    colorizeMax: hm._colorize?.max,
    displaySize: [hm._colorize?.mesh?.getBounds().width, hm._colorize?.mesh?.getBounds().height],
    displayVisible: hm._colorize?.mesh?.visible,
    layerVisible: hm.visible,
    layerAlpha: hm.alpha,
    displayParent: !!hm._colorize?.mesh?.parent,
    aggTail: hm._aggTailStart,
    pending: hm._pendingResults?.length,
    fullSplatNeeded: hm._fullSplatNeeded,
    workerFailed: hm._workerFailed,
    hasAggregator: !!hm._aggregator,
  }
})
console.log(JSON.stringify(probe, null, 1))
await browser.close()
