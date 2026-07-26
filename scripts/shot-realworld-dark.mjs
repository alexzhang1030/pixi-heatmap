import { openDocsPage } from './lib/browser.mjs'

const { browser, page } = await openDocsPage()
await page.evaluateOnNewDocument(() => localStorage.setItem('nuxt-color-mode', 'dark'))
await page.reload({ waitUntil: 'domcontentloaded' })
await page.waitForFunction(() => window.__rw && window.__rw.heatmap, { timeout: 60_000 })
await new Promise((r) => setTimeout(r, 3000))

const src = await page.evaluate(() => {
  const img = document.querySelector('#examples img')
  return { src: img?.getAttribute('src'), dark: document.documentElement.classList.contains('dark') }
})
console.log('backdrop:', JSON.stringify(src))

const clip = await page.evaluate(() => {
  const el = document.querySelector('#examples .overflow-hidden')
  el.scrollIntoView({ block: 'center', behavior: 'instant' })
  const r = el.getBoundingClientRect()
  return { x: r.x, y: r.y + window.scrollY, width: r.width, height: r.height }
})
await page.screenshot({ path: 'scripts/rw-dark-real.png', clip })
console.log('saved scripts/rw-dark-real.png')
await browser.close()
