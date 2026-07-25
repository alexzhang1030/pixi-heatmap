// A/B: two overlapping splats — same render vs two renders.
// Usage: node scripts/probe-ab.mjs webgl
import puppeteer from 'puppeteer-core'

const backend = process.argv[2] ?? 'webgl'

const browser = await puppeteer.launch({
  executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  headless: true,
  args: ['--enable-unsafe-webgpu'],
})
const page = await browser.newPage()
page.on('console', (m) => console.log('[console]', m.text()))
page.on('pageerror', (e) => console.log('[pageerror]', e.message))

await page.goto(`http://localhost:8791/lab.html?backend=${backend}&agg=0&decay=0&burst=0`)
await new Promise((r) => setTimeout(r, 1500))

const out = await page.evaluate(async () => {
  const { app, heatmap } = window.__hm
  app.ticker.stop() // no background points / updates during the experiment
  const gl = app.renderer.gl

  const readAt = (x, y) => {
    const rt = heatmap._rt
    const pixiRT = app.renderer.renderTarget.getRenderTarget(rt)
    const glRT = app.renderer.renderTarget.getGpuRenderTarget(pixiRT)
    gl.bindFramebuffer(gl.FRAMEBUFFER, glRT.framebuffer)
    const buf = new Float32Array(4)
    gl.readPixels(x, y, 1, 1, gl.RGBA, gl.FLOAT, buf)
    return Array.from(buf)
  }
  const readMid = () => readAt(310, 200)

  // Case A: both points, single update (one instanced draw)
  heatmap.clear()
  heatmap.addPoint({ x: 300, y: 200, value: 1 })
  heatmap.addPoint({ x: 320, y: 200, value: 1 })
  heatmap.update(app.renderer)
  const caseA = readMid()

  // Case B: two separate updates (two additive renders)
  heatmap.clear()
  heatmap.addPoint({ x: 300, y: 200, value: 1 })
  heatmap.update(app.renderer)
  heatmap.addPoint({ x: 320, y: 200, value: 1 })
  heatmap.update(app.renderer)
  const caseB = readMid()
  // covered only by pt300 (outside pt320's 70px quad: x < 285)
  const caseB_onlyFirst = readAt(270, 200)

  return { caseA_midpoint: caseA, caseB_midpoint: caseB, caseB_onlyFirst }
})
console.log(JSON.stringify(out))
await browser.close()
