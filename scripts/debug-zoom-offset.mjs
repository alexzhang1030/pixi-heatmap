import puppeteer from 'puppeteer-core'

const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'

const browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new', args: ['--window-size=1280,1100'] })
const page = await browser.newPage()
await page.setViewport({ width: 1280, height: 1100 })
page.on('pageerror', (e) => console.log('[pageerror]', e.message))

await page.goto('http://localhost:3000/', { waitUntil: 'domcontentloaded', timeout: 60_000 })
await new Promise((r) => setTimeout(r, 10_000))

await page.evaluate(() => {
  const el = document.querySelector('#interaction .overflow-hidden')
  window.scrollTo({ top: el.getBoundingClientRect().top + window.scrollY - 16, behavior: 'instant' })
})
await new Promise((r) => setTimeout(r, 3000))

try {
  await page.waitForFunction(() => window.__hm && window.__hm.viewport, { timeout: 30_000, polling: 250 })
} catch {
  console.log('hook state:', await page.evaluate(() => {
    const hm = window.__hm
    return hm ? Object.fromEntries(Object.entries(hm).map(([k, v]) => [k, typeof v])) : typeof hm
  }))
  throw new Error('no __hm.viewport')
}

// overlay a crosshair marker at Times Square (lng -73.9855, lat 40.7580),
// recomputed from the live viewport transform every rAF
await page.evaluate(() => {
  const R = 6378137
  const mercX = (lng) => (R * lng * Math.PI) / 180
  const mercY = (lat) => R * Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360))
  const bbox = [-74.18816, 40.559153, -73.701743, 40.911945]
  const ox = (mercX(bbox[0]) + mercX(bbox[2])) / 2
  const oy = (mercY(bbox[1]) + mercY(bbox[3])) / 2
  // layer-local coords (same projection as the heatmap points)
  const lx = (mercX(-73.9855) - mercX(bbox[0])) / 50
  const ly = (mercY(bbox[3]) - mercY(40.758)) / 50

  const marker = document.createElement('div')
  marker.style.cssText =
    'position:fixed;z-index:9999;width:14px;height:14px;margin:-7px 0 0 -7px;pointer-events:none;' +
    'border:2px solid magenta;border-radius:50%;box-shadow:0 0 2px #000'
  document.body.appendChild(marker)

  function track() {
    const { viewport, heatmap } = window.__hm
    // layer-local → world: layer is positioned at (-worldW/2, -worldH/2) inside the viewport
    const world = { x: lx + heatmap.x, y: ly + heatmap.y }
    const screen = viewport.toGlobal(world)
    const rect = document.querySelector('#interaction canvas').getBoundingClientRect()
    marker.style.left = `${rect.left + screen.x}px`
    marker.style.top = `${rect.top + screen.y}px`
    requestAnimationFrame(track)
  }
  track()
})

async function zoomAt(x, y, ticks, name) {
  await page.mouse.move(x, y)
  await page.keyboard.down('Control')
  for (let i = 0; i < ticks; i++) {
    await page.mouse.wheel({ deltaY: -240 })
    await new Promise((r) => setTimeout(r, 120))
  }
  await page.keyboard.up('Control')
  await new Promise((r) => setTimeout(r, 2500))
  await page.screenshot({ path: `scripts/zm-${name}.png` })
  const s = await page.evaluate(() => window.__hm.viewport.scale.x)
  console.log(name, 'zoom =', s.toFixed(4))
}

const box = await (await page.$('#interaction canvas')).boundingBox()
const cx = box.x + box.width / 2
const cy = box.y + box.height / 2

await page.screenshot({ path: 'scripts/zm-fit.png' })
await zoomAt(cx, cy, 2, 'z1')
await zoomAt(cx, cy, 2, 'z2')
await zoomAt(cx, cy, 2, 'z3')
// zoom back out
await page.mouse.move(cx, cy)
await page.keyboard.down('Control')
for (let i = 0; i < 6; i++) {
  await page.mouse.wheel({ deltaY: 240 })
  await new Promise((r) => setTimeout(r, 120))
}
await page.keyboard.up('Control')
await new Promise((r) => setTimeout(r, 2500))
await page.screenshot({ path: 'scripts/zm-back-out.png' })
console.log('back-out zoom =', await page.evaluate(() => window.__hm.viewport.scale.x))

await browser.close()
