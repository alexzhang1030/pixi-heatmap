import puppeteer from "puppeteer-core"

import { CHROME } from "./lib/browser.mjs"

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: "new",
  args: ["--window-size=1280,1000"],
})
const page = await browser.newPage()
const pageErrors = []

page.on("pageerror", (error) => pageErrors.push(error.message))

await page.evaluateOnNewDocument(() => {
  const calls = {
    arrays: 0,
    arraysInstanced: 0,
    elements: 0,
    elementsInstanced: 0,
  }
  const prototype =
    globalThis.WebGL2RenderingContext?.prototype ??
    globalThis.WebGLRenderingContext?.prototype

  for (const [method, counter] of [
    ["drawArrays", "arrays"],
    ["drawArraysInstanced", "arraysInstanced"],
    ["drawElements", "elements"],
    ["drawElementsInstanced", "elementsInstanced"],
  ]) {
    const original = prototype?.[method]

    if (typeof original !== "function") continue

    Object.defineProperty(prototype, method, {
      configurable: true,
      writable: true,
      value(...args) {
        calls[counter]++
        return original.apply(this, args)
      },
    })
  }

  globalThis.__heatmapDrawCalls = calls
})

await page.goto("http://localhost:3000/", {
  waitUntil: "domcontentloaded",
  timeout: 60_000,
})
await page.waitForFunction(() => globalThis.__playground?.heatmap, {
  timeout: 60_000,
})

const result = await page.evaluate(() => {
  const { app, heatmap: existing } = globalThis.__playground
  const HeatmapLayer = existing.constructor
  const pointCount = 500_000
  const points = new Float32Array(pointCount * 3)

  for (let index = 0; index < pointCount; index++) {
    const offset = index * 3

    points[offset] = index % 800
    points[offset + 1] = Math.floor(index / 800) % 500
    points[offset + 2] = 1
  }

  const probe = new HeatmapLayer({
    width: 800,
    height: 500,
    radius: 20,
    maxIntensity: 10,
    resolution: 1,
    aggregation: false,
    worker: false,
  })

  probe.setRaw(points, pointCount)
  existing.visible = false
  app.stage.addChild(probe)
  app.ticker.stop()

  const calls = globalThis.__heatmapDrawCalls

  for (const key of Object.keys(calls)) calls[key] = 0

  const render = app.renderer.render.bind(app.renderer)
  let rendererCalls = 0

  app.renderer.render = (options) => {
    rendererCalls++
    return render(options)
  }

  probe.update(app.renderer)
  app.renderer.render({ container: app.stage })
  app.renderer.render = render

  const chunks = probe._intensity._chunks
  const output = {
    rendererCalls,
    gpuDrawCalls: Object.values(calls).reduce((sum, value) => sum + value, 0),
    calls: { ...calls },
    chunks: chunks.length,
    instances: chunks.reduce(
      (sum, chunk) => sum + chunk.mesh.geometry.instanceCount,
      0,
    ),
    capacity: chunks.reduce((sum, chunk) => sum + chunk.data.length / 3, 0),
  }

  app.stage.removeChild(probe)
  probe.destroy()
  existing.visible = true

  return output
})

await browser.close()

if (
  result.rendererCalls !== 2 ||
  result.gpuDrawCalls !== 2 ||
  result.calls.arraysInstanced !== 1 ||
  result.calls.elements !== 1 ||
  result.chunks !== 1 ||
  result.instances !== 500_000 ||
  result.capacity !== 524_288 ||
  pageErrors.length > 0
) {
  throw new Error(
    `draw-call verification failed: ${JSON.stringify({ result, pageErrors })}`,
  )
}

console.log(JSON.stringify(result))
