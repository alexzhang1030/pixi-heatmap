import { openDocsPage } from './lib/browser.mjs'

const { browser, page } = await openDocsPage()
await new Promise((r) => setTimeout(r, 5000))

// hottest heat pixel = most red-dominant (works on light tiles too)
const peak = await page.evaluate(() => {
  const { app, viewport } = window.__hm
  app.render()
  const gl = app.renderer.gl
  const w = gl.drawingBufferWidth
  const h = gl.drawingBufferHeight
  const px = new Uint8Array(w * h * 4)
  gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px)
  let best = 30
  let bx = 0
  let by = 0
  for (let y = 0; y < h; y += 2) {
    for (let x = 0; x < w; x += 2) {
      const i = (y * w + x) * 4
      const heat = px[i] - px[i + 2]
      if (heat > best) { best = heat; bx = x; by = y }
    }
  }
  const res = app.renderer.resolution
  const world = viewport.toWorld(bx / res, (h - 1 - by) / res)
  return { x: world.x, y: world.y }
})
console.log('peak world:', JSON.stringify(peak))

const series = await page.evaluate(async ({ peak }) => {
  const { app, viewport } = window.__hm
  const fit = viewport.scale.x
  const out = []
  for (let i = 0; i < 24; i++) {
    const target = fit * Math.pow(8, i / 23)
    viewport.setZoom(target)
    viewport.moveCenter(peak.x, peak.y)
    await new Promise((r) => setTimeout(r, 60))
    app.render()
    const gl = app.renderer.gl
    const w = gl.drawingBufferWidth
    const h = gl.drawingBufferHeight
    const px = new Uint8Array(w * h * 4)
    gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px)
    const res = app.renderer.resolution
    const screen = viewport.toGlobal(peak)
    const x = Math.round(screen.x * res)
    const y = h - 1 - Math.round(screen.y * res)
    const i4 = (y * w + x) * 4
    out.push({ zoom: +(viewport.scale.x / fit).toFixed(2), heat: px[i4] - px[i4 + 2], r: px[i4], g: px[i4 + 1], b: px[i4 + 2] })
  }
  return out
}, { peak })

for (const s of series) console.log(`zoom ${String(s.zoom).padStart(5)}×  heat(r-b)=${String(s.heat).padStart(4)}  rgb(${s.r},${s.g},${s.b})`)
await browser.close()
