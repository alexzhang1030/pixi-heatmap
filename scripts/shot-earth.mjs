import { openDocsPage } from './lib/browser.mjs'

const { browser, page } = await openDocsPage()
await page.waitForFunction(() => window.__earth && window.__earth.heatmap, { timeout: 60_000 })
await new Promise((r) => setTimeout(r, 8000))

const info = await page.evaluate(() => ({
  ingested: window.__earth.ingested,
}))
console.log('earth:', JSON.stringify(info))

const clip = await page.evaluate(() => {
  const el = document.querySelector('#stress .overflow-hidden')
  el.scrollIntoView({ block: 'center', behavior: 'instant' })
  const r = el.getBoundingClientRect()
  return { x: r.x, y: r.y + window.scrollY, width: r.width, height: r.height }
})
await page.screenshot({ path: 'scripts/earth-check.png', clip })
console.log('saved scripts/earth-check.png')
await browser.close()
