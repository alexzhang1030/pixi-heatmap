import puppeteer from 'puppeteer-core'
const browser = await puppeteer.launch({
  executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  headless: true,
  args: ['--enable-unsafe-webgpu', '--enable-dawn-features=emit_dawn_warnings'],
})
const page = await browser.newPage()
page.on('console', (m) => console.log('[console]', m.text()))
page.on('pageerror', (e) => console.log('[pageerror]', e.message))
await page.goto('http://localhost:8791/lab.html?backend=webgpu&agg=1&worker=1&decay=0.02&burst=120')
await new Promise((r) => setTimeout(r, 6000))
const info = await page.evaluate(() => {
  const { heatmap } = window.__hm
  return {
    decayMeshRenderable: heatmap._decayPass?.mesh.renderable,
    rootRenderable: heatmap._intensity.root.renderable,
    stagingRenderable: heatmap._intensity.stagingRoot.renderable,
    frameChildren: heatmap._frame.children.map((c) => c.label || c.constructor.name),
    rtIsBack: heatmap._rt === heatmap._rtBack,
  }
})
console.log(JSON.stringify(info))
await browser.close()
