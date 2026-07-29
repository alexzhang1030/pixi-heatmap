import puppeteer from "puppeteer-core"

import { CHROME } from "./lib/browser.mjs"

const url = process.argv[2] ?? "http://127.0.0.1:3000/#interaction"
const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: "new",
  args: ["--enable-unsafe-webgpu", "--window-size=1280,1100"],
})
const page = await browser.newPage()

await page.setViewport({ width: 1280, height: 1100 })

try {
  await page.goto(url, {
    waitUntil: "domcontentloaded",
    timeout: 60_000,
  })
  await page.waitForFunction(() => window.__hm?.zoomBounds, {
    timeout: 60_000,
  })

  const result = await page.evaluate(() => {
    const { app, heatmap, viewport, zoomBounds } = window.__hm

    function measure(scale) {
      viewport.scale.set(scale)
      heatmap.resumeAutoZoom()
      heatmap.update(app.renderer)

      return {
        visual: viewport.scale.x,
        effective: heatmap.zoom,
        aggregationCellSize: heatmap.aggregationCellSize,
      }
    }

    const lowScale = zoomBounds.min * 0.7
    const highScale = zoomBounds.max * 1.5

    return {
      bounds: zoomBounds,
      low: measure(lowScale),
      high: measure(highScale),
      lowScale,
      highScale,
    }
  })

  const epsilon = 1e-6
  const checks = [
    Math.abs(result.low.visual - result.lowScale) <= epsilon,
    Math.abs(result.low.effective - result.bounds.min) <= epsilon,
    Math.abs(result.high.visual - result.highScale) <= epsilon,
    Math.abs(result.high.effective - result.bounds.max) <= epsilon,
    result.low.aggregationCellSize < Number.POSITIVE_INFINITY,
    result.high.aggregationCellSize > 0,
  ]

  console.log(JSON.stringify(result))

  if (checks.some((passed) => !passed)) {
    throw new Error(
      `zoom bounds verification failed: ${JSON.stringify(result)}`,
    )
  }
} finally {
  await browser.close()
}
