import { openDocsPage, scrollToDemo } from './lib/browser.mjs'

const { browser, page } = await openDocsPage()
await scrollToDemo(page)
await new Promise((r) => setTimeout(r, 4000))

// centroid of bright pixels read straight from the WebGL drawing buffer
// (same task as the render, so preserveDrawingBuffer doesn't matter)
async function measure(label, localX, localY) {
  const r = await page.evaluate(
    ({ localX, localY }) => {
      const { app, heatmap, viewport } = window.__hm
      app.render()
      const gl = app.renderer.gl
      const w = gl.drawingBufferWidth
      const h = gl.drawingBufferHeight
      const px = new Uint8Array(w * h * 4)
      gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px)
      let sx = 0, sy = 0, sw = 0
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const i = (y * w + x) * 4
          const lum = px[i] + px[i + 1] + px[i + 2]
          if (lum > 60) {
            sx += x * lum
            sy += (h - 1 - y) * lum // GL is bottom-up; report top-down CSS coords
            sw += lum
          }
        }
      }
      const res = app.renderer.resolution
      const predicted = viewport.toGlobal({ x: localX + heatmap.x, y: localY + heatmap.y })
      return {
        rendered: sw > 0 ? { x: sx / sw / res, y: sy / sw / res } : null,
        predicted,
        scale: viewport.scale.x,
      }
    },
    { localX, localY },
  )
  if (!r.rendered) { console.log(label, ': no blob'); return }
  console.log(
    `${label}: offset=(${(r.rendered.x - r.predicted.x).toFixed(2)}, ${(r.rendered.y - r.predicted.y).toFixed(2)}) canvas px`,
    `rendered=(${r.rendered.x.toFixed(1)}, ${r.rendered.y.toFixed(1)}) predicted=(${r.predicted.x.toFixed(1)}, ${r.predicted.y.toFixed(1)}) scale=${r.scale.toFixed(3)}`,
  )
}

async function setZoom(scale, cx = 0, cy = 0) {
  await page.evaluate(({ scale, cx, cy }) => {
    const { viewport } = window.__hm
    viewport.setZoom(scale)
    viewport.moveCenter(cx, cy)
  }, { scale, cx, cy })
  await new Promise((r) => setTimeout(r, 1200))
}

const info = await page.evaluate(() => {
  const { heatmap, viewport } = window.__hm
  const tiles = viewport.children.find((c) => c !== heatmap)
  tiles.renderable = false
  heatmap.setMaxIntensity(1)
  heatmap.setPoints([{ x: viewport.worldWidth / 2, y: viewport.worldHeight / 2, value: 1 }])
  return { w: viewport.worldWidth, h: viewport.worldHeight, fit: viewport.scale.x }
})
await new Promise((r) => setTimeout(r, 1000))

const cx = info.w / 2
const cy = info.h / 2
console.log('--- single center probe, tiles hidden ---')
await measure('fit        ', cx, cy)
await setZoom(info.fit * 2)
await measure('zoom x2    ', cx, cy)
await setZoom(info.fit * 8)
await measure('zoom x8    ', cx, cy)
await setZoom(info.fit * 8, 100, 60)
await measure('x8 panned  ', cx, cy)

await browser.close()
