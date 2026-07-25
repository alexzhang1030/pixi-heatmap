// Logs every renderer.render call into the heatmap RT during a burst:
// clear flag, container label, target identity — plus resize/adaptive events.
// Usage: node scripts/probe-sequence.mjs webgl [burst]
import puppeteer from 'puppeteer-core'

const backend = process.argv[2] ?? 'webgl'
const burst = process.argv[3] ?? '60'

const browser = await puppeteer.launch({
  executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  headless: true,
  args: ['--enable-unsafe-webgpu'],
})
const page = await browser.newPage()
page.on('console', (m) => console.log('[console]', m.text()))
page.on('pageerror', (e) => console.log('[pageerror]', e.message))

await page.goto(`http://localhost:8791/lab.html?backend=${backend}&agg=0&decay=0&burst=${burst}`)
await new Promise((r) => setTimeout(r, 1200))

await page.evaluate(() => {
  const { app, heatmap } = window.__hm
  const log = []
  window.__renderLog = log

  const origRender = app.renderer.render.bind(app.renderer)
  let uid = 0
  const ids = new WeakMap()
  const idOf = (o) => {
    if (!ids.has(o)) ids.set(o, ++uid)
    return ids.get(o)
  }

  app.renderer.render = (opts) => {
    if (opts?.target) {
      log.push({
        t: Math.round(performance.now()),
        target: idOf(opts.target),
        clear: opts.clear,
        what: opts.container?.label ?? opts.container?.constructor?.name,
        instances: opts.container?.geometry?.instanceCount ?? opts.container?.children?.length,
      })
    }
    return origRender(opts)
  }

  const origResize = heatmap._resizeTargets.bind(heatmap)
  heatmap._resizeTargets = () => {
    log.push({ t: Math.round(performance.now()), event: 'resizeTargets', scale: heatmap._resolutionScale })
    origResize()
  }
})

await new Promise((r) => setTimeout(r, 4000))

const out = await page.evaluate(() => {
  const { heatmap } = window.__hm
  return {
    log: window.__renderLog,
    adaptive: !!heatmap._adaptive,
    scale: heatmap._resolutionScale,
    resolutionOption: heatmap._options.resolution,
  }
})

console.log(JSON.stringify(out, null, 1).slice(0, 6000))
await browser.close()
