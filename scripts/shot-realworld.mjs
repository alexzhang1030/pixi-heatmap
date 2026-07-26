import { openDocsPage } from './lib/browser.mjs'

const { browser, page } = await openDocsPage()

// let all demos hydrate and layout settle before anything else
await page.waitForFunction(() => window.__rw && window.__rw.heatmap, { timeout: 60_000 })
await new Promise((r) => setTimeout(r, 3000))

async function shotRealWorld(name, { dark = false, dataset = null } = {}) {
  await page.evaluate((d) => {
    document.documentElement.classList.toggle('dark', d)
  }, dark)
  if (dataset) {
    await page.evaluate((ds) => {
      const buttons = [...document.querySelectorAll('#examples button')]
      buttons.find((b) => b.textContent.trim().toLowerCase().includes(ds))?.click()
    }, dataset)
    await new Promise((r) => setTimeout(r, 1500))
  }
  await new Promise((r) => setTimeout(r, 800))
  const clip = await page.evaluate(() => {
    const el = document.querySelector('#examples .overflow-hidden')
    el.scrollIntoView({ block: 'center', behavior: 'instant' })
    const r = el.getBoundingClientRect()
    // captureBeyondViewport (default) interprets clip as page coordinates
    return { x: r.x, y: r.y + window.scrollY, width: r.width, height: r.height }
  })
  await page.screenshot({ path: `scripts/rw-${name}.png`, clip })
  console.log(`saved scripts/rw-${name}.png`)
}

await shotRealWorld('taxi-light')
await shotRealWorld('taxi-dark', { dark: true })
await shotRealWorld('poi-dark', { dark: true, dataset: 'poi' })
await shotRealWorld('gowalla-light', { dark: false, dataset: 'gowalla' })
await browser.close()
