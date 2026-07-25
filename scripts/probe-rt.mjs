// Reads raw accumulation-RT float pixels at known arc positions after a burst.
// Usage: node scripts/probe-rt.mjs <backend> <query>
import puppeteer from 'puppeteer-core'

const backend = process.argv[2] ?? 'webgl'
const query = process.argv[3] ?? 'agg=1&worker=1&decay=0&burst=60'

const browser = await puppeteer.launch({
  executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  headless: true,
  args: ['--enable-unsafe-webgpu', '--window-size=800,560'],
})
const page = await browser.newPage()
await page.setViewport({ width: 800, height: 560 })
page.on('console', (m) => console.log('[console]', m.text()))
page.on('pageerror', (e) => console.log('[pageerror]', e.message))

await page.goto(`http://localhost:8791/lab.html?backend=${backend}&${query}`)
await new Promise((r) => setTimeout(r, 4000))

const out = await page.evaluate(async () => {
  const { app, heatmap } = window.__hm
  const rt = heatmap._rt
  const result = {
    format: rt.source.format,
    width: rt.source.width,
    height: rt.source.height,
    resolutionScale: heatmap._resolutionScale,
    samples: {},
  }

  const gl = app.renderer.gl
  const pixiRT = app.renderer.renderTarget.getRenderTarget(rt)
  const glRT = app.renderer.renderTarget.getGpuRenderTarget(pixiRT)

  gl.bindFramebuffer(gl.FRAMEBUFFER, glRT.framebuffer)

  const arcPoint = (theta) => ({
    x: Math.round(720 * (0.5 + 0.35 * Math.cos(theta))),
    y: Math.round(400 * (0.5 + 0.35 * Math.sin(theta))),
  })
  const targets = {
    start: arcPoint(0.07),
    middle: arcPoint(1.05),
    end: arcPoint(2.07),
    interior: { x: 360, y: 200 },
  }

  const h = pixiRT.height
  const readOne = (p, flip) => {
    const buf = new Float32Array(4)
    const y = flip ? h - 1 - p.y : p.y
    gl.readPixels(p.x, y, 1, 1, gl.RGBA, gl.FLOAT, buf)
    const err = gl.getError()
    if (err !== 0) return { error: err }
    return Array.from(buf).map((v) => Math.round(v * 1000) / 1000)
  }

  // whole-RT G statistics: total weight, non-zero pixel count, max
  const full = new Float32Array(pixiRT.width * pixiRT.height * 4)
  gl.readPixels(0, 0, pixiRT.width, pixiRT.height, gl.RGBA, gl.FLOAT, full)
  let gSum = 0
  let rSum = 0
  let nz = 0
  let gMax = 0
  for (let i = 0; i < full.length; i += 4) {
    const g = full[i + 1]
    if (g > 0) nz++
    gSum += g
    rSum += full[i]
    if (g > gMax) gMax = g
  }
  result.rtStats = {
    gSum: Math.round(gSum),
    rSum: Math.round(rSum),
    nonZeroPixels: nz,
    gMax,
  }
  result.internals = {
    storeCount: heatmap._store.count,
    aggTailStart: heatmap._aggTailStart,
    fullSplatNeeded: heatmap._fullSplatNeeded,
    appendsSinceSync: heatmap._appendsSinceSync,
    pendingSplat: !!heatmap._pendingSplat,
    pendingResult: !!heatmap._pendingResult,
    rtDirty: heatmap._rtDirty,
    epoch: heatmap._epoch,
    workerActive: !!heatmap._aggregator,
    chunkInstances: heatmap._intensity._chunks.map((c) => c.mesh.geometry.instanceCount),
    cellSize: heatmap._options.aggregationCellSize,
  }

  for (const [name, p] of Object.entries(targets)) {
    result.samples[name] = { at: p, flipped: readOne(p, true), raw: readOne(p, false) }
  }

  // also scan a horizontal strip through the arc middle for the R/G profile
  const strip = new Float32Array(720 * 4)
  gl.readPixels(0, h - 1 - 321, 720, 1, gl.RGBA, gl.FLOAT, strip)
  const stripErr = gl.getError()
  if (stripErr === 0) {
    const prof = []
    for (let x = 400; x <= 580; x += 10) {
      prof.push([x, Math.round(strip[x * 4] * 1000) / 1000, Math.round(strip[x * 4 + 1] * 1000) / 1000])
    }
    result.stripY321 = prof
  } else {
    result.stripError = stripErr
  }

  return result
})

console.log(JSON.stringify(out, null, 2))
await browser.close()
