import puppeteer from "puppeteer-core"

import { CHROME } from "./lib/browser.mjs"

const backend = process.argv[2] ?? "webgl"
const samples = Number.parseInt(process.argv[3] ?? "8", 10)
const points = Number.parseInt(process.argv[4] ?? "1000000", 10)
const scenario = process.argv[5] ?? "replace"
const docsUrl = process.env.DOCS_URL ?? "http://127.0.0.1:3000/#capacity"

if (backend !== "webgl" && backend !== "webgpu") {
  throw new Error(`unsupported backend: ${backend}`)
}
if (!Number.isSafeInteger(samples) || samples < 1) {
  throw new Error(`samples must be a positive integer: ${samples}`)
}
if (!Number.isSafeInteger(points) || points < 1 || points > 1_000_000) {
  throw new Error(`points must be between 1 and 1,000,000: ${points}`)
}
if (!["static", "resplat", "replace", "aggregate"].includes(scenario)) {
  throw new Error(`unsupported scenario: ${scenario}`)
}

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: "new",
  args: ["--enable-unsafe-webgpu", "--window-size=1280,1000"],
})
const page = await browser.newPage()

await page.setViewport({ width: 1280, height: 1000 })

try {
  await page.goto(docsUrl, {
    waitUntil: "domcontentloaded",
    timeout: 60_000,
  })
  await page.evaluate(() =>
    document
      .querySelector("#capacity")
      ?.scrollIntoView({ block: "center", behavior: "instant" }),
  )
  await page.waitForFunction(() => globalThis.__aggregateCapacity?.heatmap, {
    timeout: 60_000,
  })

  if (backend === "webgpu") {
    await page.evaluate(() => {
      const buttons = [
        ...document.querySelectorAll(
          '[data-testid="aggregate-backend"] button',
        ),
      ]
      const button = buttons.find(
        (candidate) => candidate.textContent?.trim().toLowerCase() === "webgpu",
      )

      if (!button) throw new Error("WebGPU control is missing")
      button.click()
    })
    await page.waitForFunction(
      () => globalThis.__aggregateCapacity?.backend === "webgpu",
      { timeout: 60_000 },
    )
  }

  const report = await page.evaluate(
    async ({ sampleCount, pointCount, mode }) => {
      const hook = globalThis.__aggregateCapacity
      const { app } = hook
      const renderer = app.renderer
      const source = new Float32Array(pointCount * 3)
      const rows = []
      const aggregate = mode === "aggregate"

      for (let index = 0; index < pointCount; index++) {
        const offset = index * 3
        const xHash = Math.imul(index ^ 0x9e3779b9, 1597334677) >>> 0
        const yHash = Math.imul(index ^ 0x85ebca6b, 3812015801) >>> 0

        source[offset] = (xHash / 4294967296) * 720
        source[offset + 1] = (yHash / 4294967296) * 380
        source[offset + 2] = aggregate ? 0.001 : 1
      }

      const heatmap = new hook.heatmap.constructor({
        width: 720,
        height: 380,
        radius: 4,
        aggregation: false,
        worker: false,
        aggregationCellSize: 2,
        pointStorage: aggregate ? "aggregate" : "retained",
        accumulationPrecision: "high",
        maxIntensity: aggregate ? 100 : 10_000,
        resolution: 1,
      })
      const synchronize = async () => {
        if (renderer.type === 2) {
          await renderer.gpu.device.queue.onSubmittedWorkDone()

          return
        }
        renderer.gl.finish()
      }
      const measure = async () => {
        const start = performance.now()

        if (mode === "replace") heatmap.setRaw(source, pointCount)
        if (mode === "aggregate") {
          heatmap.addPoints(source, pointCount)
        }
        const afterInput = performance.now()

        if (mode === "resplat") {
          heatmap.setRadius(heatmap.radius === 4 ? 4.01 : 4)
        }
        heatmap.update(renderer)
        const afterUpdateSubmit = performance.now()

        await synchronize()
        const afterAccumulationSync = performance.now()

        app.render()
        const afterDisplaySubmit = performance.now()

        await synchronize()
        const afterDisplaySync = performance.now()

        return {
          inputMs: afterInput - start,
          updateSubmitMs: afterUpdateSubmit - afterInput,
          accumulationWaitMs: afterAccumulationSync - afterUpdateSubmit,
          displaySubmitMs: afterDisplaySubmit - afterAccumulationSync,
          displayWaitMs: afterDisplaySync - afterDisplaySubmit,
          totalMs: afterDisplaySync - start,
        }
      }

      hook.stop()
      app.ticker.stop()
      hook.heatmap.renderable = false
      app.stage.addChild(heatmap)
      heatmap.setRaw(source, pointCount)
      heatmap.update(renderer)
      app.render()
      await synchronize()
      for (let index = 0; index < 3; index++) await measure()
      for (let index = 0; index < sampleCount; index++) {
        rows.push(await measure())
      }

      return {
        backend: renderer.type === 2 ? "webgpu" : "webgl",
        count: pointCount,
        scenario: mode,
        retainedPoints: heatmap.renderPointCount,
        representedPoints: heatmap.pointCount,
        rows,
      }
    },
    { sampleCount: samples, pointCount: points, mode: scenario },
  )
  const sorted = (key) =>
    report.rows.map((row) => row[key]).sort((left, right) => left - right)
  const percentile = (values, ratio) =>
    values[Math.min(values.length - 1, Math.floor(values.length * ratio))]
  const metrics = {}

  for (const key of [
    "inputMs",
    "updateSubmitMs",
    "accumulationWaitMs",
    "displaySubmitMs",
    "displayWaitMs",
    "totalMs",
  ]) {
    const values = sorted(key)

    metrics[key] = {
      median: percentile(values, 0.5),
      p90: percentile(values, 0.9),
      min: values[0],
      max: values.at(-1),
    }
  }

  console.log(
    JSON.stringify(
      {
        backend: report.backend,
        points: report.count,
        scenario: report.scenario,
        representedPoints: report.representedPoints,
        retainedPoints: report.retainedPoints,
        samples,
        metrics,
      },
      null,
      2,
    ),
  )
} finally {
  await browser.close()
}
