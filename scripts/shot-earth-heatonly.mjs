import { openDocsPage } from './lib/browser.mjs'

const { browser, page } = await openDocsPage()
await page.waitForFunction(() => window.__earth && window.__earth.heatmap, { timeout: 60_000 })
await new Promise((r) => setTimeout(r, 5000))

// hide the backdrop so only the heat layer is visible
await page.evaluate(() => {
  const img = document.querySelector('#stress img')
  if (img) img.style.display = 'none'
})
await new Promise((r) => setTimeout(r, 500))

const clip = await page.evaluate(() => {
  const el = document.querySelector('#stress .overflow-hidden')
  el.scrollIntoView({ block: 'center', behavior: 'instant' })
  const r = el.getBoundingClientRect()
  return { x: r.x, y: r.y + window.scrollY, width: r.width, height: r.height }
})
await page.screenshot({ path: 'scripts/earth-heat-only.png', clip })
console.log('saved')
await browser.close()
