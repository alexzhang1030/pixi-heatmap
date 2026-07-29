import puppeteer from 'puppeteer-core'

const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'

const browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new', args: ['--window-size=1280,1100'] })
const page = await browser.newPage()
await page.setViewport({ width: 1280, height: 1100 })
page.on('pageerror', (e) => console.log('[pageerror]', e.message))
page.on('console', (m) => {
  if (m.type() === 'error') console.log('[console.error]', m.text())
})
await page.goto('http://localhost:3000/', { waitUntil: 'networkidle2', timeout: 90_000 })
await page.waitForFunction(() => window.__hm?.heatmap && window.__hm?.viewport, { timeout: 60_000 })
await page.evaluate(() => {
  const el = document.querySelector('#interaction .overflow-hidden')
  window.scrollTo({ top: el.getBoundingClientRect().top + window.scrollY - 16, behavior: 'instant' })
})
await new Promise((r) => setTimeout(r, 4000))
await page.screenshot({ path: 'scripts/vp3-fit.png' })

// project midtown (lng -73.985, lat 40.755) to screen coords via the viewport
const mid = await page.evaluate(() => {
  const R = 6378137
  const mercX = (lng) => (R * lng * Math.PI) / 180
  const mercY = (lat) => R * Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360))
  const { viewport } = window.__hm
  // world origin from bbox (same math as the component)
  const bbox = [-74.18816, 40.559153, -73.701743, 40.911945]
  const ox = (mercX(bbox[0]) + mercX(bbox[2])) / 2
  const oy = (mercY(bbox[1]) + mercY(bbox[3])) / 2
  const wx = (mercX(-73.985) - ox) / 50
  const wy = -(mercY(40.755) - oy) / 50
  const s = viewport.toGlobal({ x: wx, y: wy })
  const c = document.querySelector('#interaction canvas').getBoundingClientRect()
  return { x: s.x + c.left, y: s.y + c.top, wx, wy }
})
console.log('midtown screen:', mid)

// ctrl-zoom x2 onto midtown, twice
await page.mouse.move(mid.x, mid.y)
for (let round = 0; round < 2; round++) {
  await page.keyboard.down('Control')
  for (let i = 0; i < 3; i++) {
    await page.mouse.wheel({ deltaY: -240 })
    await new Promise((r) => setTimeout(r, 150))
  }
  await page.keyboard.up('Control')
  await new Promise((r) => setTimeout(r, 1500))
}
await new Promise((r) => setTimeout(r, 1500))
await page.screenshot({ path: 'scripts/vp3-zoomed-on-midtown.png' })
console.log(await page.evaluate(() => ({ zoom: window.__hm.viewport.scale.x })))

await browser.close()
