import puppeteer from "puppeteer-core"

import { CHROME } from "./lib/browser.mjs"

const backend = process.argv[2] ?? "webgl"
const pointCount = Number.parseInt(process.argv[3] ?? "1000000", 10)
const motion = process.argv[4] ?? "mixed"
const measuredFrames = Number.parseInt(process.argv[5] ?? "240", 10)
const docsUrl = process.env.DOCS_URL ?? "http://127.0.0.1:3000/#stress"

if (backend !== "webgl" && backend !== "webgpu") {
  throw new Error(`unsupported backend: ${backend}`)
}
if (!Number.isSafeInteger(pointCount) || pointCount < 1 || pointCount > 16_000_000) {
  throw new Error(`points must be between 1 and 16,000,000: ${pointCount}`)
}
if (!["pan", "zoom", "mixed"].includes(motion)) {
  throw new Error(`unsupported motion: ${motion}`)
}
if (!Number.isSafeInteger(measuredFrames) || measuredFrames < 30) {
  throw new Error(`measured frames must be an integer of at least 30`)
}

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: "new",
  args: ["--enable-unsafe-webgpu", "--window-size=1280,1000"],
})
const page = await browser.newPage()
const browserErrors = []

await page.setViewport({ width: 1280, height: 1000 })
page.setDefaultTimeout(120_000)
page.on("console", (message) => {
  if (
    message.type() === "error" &&
    !message.text().includes("`--localstorage-file` was provided without")
  ) {
    browserErrors.push(`[console] ${message.text()}`)
  }
})
page.on("pageerror", (error) => {
  browserErrors.push(`[pageerror] ${error.message}`)
})

function percentile(values, ratio) {
  const sorted = [...values].sort((left, right) => left - right)
  const index = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil(sorted.length * ratio) - 1),
  )

  return sorted[index]
}

function summarize(values) {
  return {
    median: percentile(values, 0.5),
    p95: percentile(values, 0.95),
    p99: percentile(values, 0.99),
    max: Math.max(...values),
  }
}

try {
  await page.goto(docsUrl, {
    waitUntil: "domcontentloaded",
    timeout: 60_000,
  })
  await page.evaluate(() =>
    document
      .querySelector("#stress")
      ?.scrollIntoView({ block: "center", behavior: "instant" }),
  )
  await page.waitForFunction(() => globalThis.__stress?.heatmap)

  if (backend === "webgpu") {
    await page.evaluate(() => {
      const button = [
        ...document.querySelectorAll('[data-testid="stress-backend"] button'),
      ].find(
        (candidate) => candidate.textContent?.trim().toLowerCase() === "webgpu",
      )

      if (!button) throw new Error("WebGPU control is missing")
      button.click()
    })
    await page.waitForFunction(
      () =>
        globalThis.__stress?.requestedBackend === "webgpu" &&
        globalThis.__stress?.backend === "webgpu",
      { timeout: 60_000 },
    )
  }

  const report = await page.evaluate(
    async ({ count, frameCount, motionPath }) => {
      const WORLD_WIDTH = 720
      const WORLD_HEIGHT = 380
      const hook = globalThis.__stress
      const { app } = hook
      const renderer = app.renderer

      app.ticker.stop()
      for (const child of app.stage.children) child.renderable = false

      const sourceStartedAt = performance.now()
      const source = new Float32Array(count * 3)

      for (let index = 0; index < count; index++) {
        const offset = index * 3
        const xHash = Math.imul(index ^ 0x9e3779b9, 1597334677) >>> 0
        const yHash = Math.imul(index ^ 0x85ebca6b, 3812015801) >>> 0

        source[offset] = (xHash / 4294967296) * WORLD_WIDTH
        source[offset + 1] = (yHash / 4294967296) * WORLD_HEIGHT
        source[offset + 2] = 1
      }
      const sourceGenerationMs = performance.now() - sourceStartedAt
      const scene = new hook.heatmap.parent.constructor()
      const baseScale = Math.min(
        app.screen.width / WORLD_WIDTH,
        app.screen.height / WORLD_HEIGHT,
      )

      scene.pivot.set(WORLD_WIDTH / 2, WORLD_HEIGHT / 2)
      scene.position.set(app.screen.width / 2, app.screen.height / 2)
      scene.scale.set(baseScale)
      scene.renderable = true

      const heatmap = new hook.heatmap.constructor({
        width: WORLD_WIDTH,
        height: WORLD_HEIGHT,
        radius: 4,
        minZoom: baseScale * 0.6,
        maxZoom: baseScale * 6,
        aggregation: false,
        worker: false,
        maxIntensity: Math.max(64, count / 2_000),
        toneMapping: "adaptive",
        accumulationPrecision: "high",
        resolution: 1,
      })
      const ingestionStartedAt = performance.now()

      heatmap.setRaw(source, count)
      const ingestionMs = performance.now() - ingestionStartedAt

      scene.addChild(heatmap)
      app.stage.addChild(scene)

      const initialStartedAt = performance.now()

      heatmap.update(renderer)
      app.render()
      if (renderer.type === 2) {
        await renderer.gpu.device.queue.onSubmittedWorkDone()
      } else {
        renderer.gl.finish()
      }
      const initialFrameMs = performance.now() - initialStartedAt

      const nextFrame = () =>
        new Promise((resolve) => requestAnimationFrame(resolve))
      const baselineIntervals = []
      let previousTimestamp

      for (let frame = 0; frame < 90; frame++) {
        const timestamp = await nextFrame()

        if (previousTimestamp !== undefined && frame >= 30) {
          baselineIntervals.push(timestamp - previousTimestamp)
        }
        previousTimestamp = timestamp
        heatmap.update(renderer)
        app.render()
      }

      const frameIntervals = []
      const updateTimes = []
      const renderTimes = []
      const workTimes = []

      previousTimestamp = undefined
      for (let frame = 0; frame < frameCount; frame++) {
        const timestamp = await nextFrame()

        if (previousTimestamp !== undefined) {
          frameIntervals.push(timestamp - previousTimestamp)
        }
        previousTimestamp = timestamp

        const progress = frame / Math.max(1, frameCount - 1)
        const phase = progress * Math.PI * 4
        const zoomProgress = (Math.sin(phase) + 1) / 2
        const scaleFactor =
          motionPath === "pan"
            ? 1
            : Math.exp(
                Math.log(0.6) +
                  zoomProgress * (Math.log(6) - Math.log(0.6)),
              )
        const panFactor = motionPath === "zoom" ? 0 : 1

        scene.scale.set(baseScale * scaleFactor)
        scene.position.set(
          app.screen.width / 2 + Math.sin(phase * 0.73) * 110 * panFactor,
          app.screen.height / 2 + Math.cos(phase * 0.51) * 60 * panFactor,
        )

        const updateStartedAt = performance.now()

        heatmap.update(renderer)
        const afterUpdate = performance.now()

        app.render()
        const afterRender = performance.now()

        updateTimes.push(afterUpdate - updateStartedAt)
        renderTimes.push(afterRender - afterUpdate)
        workTimes.push(afterRender - updateStartedAt)
      }

      if (renderer.type === 2) {
        await renderer.gpu.device.queue.onSubmittedWorkDone()
      } else {
        renderer.gl.finish()
      }

      const result = {
        backend: renderer.type === 2 ? "webgpu" : "webgl",
        pointCount: heatmap.pointCount,
        renderPointCount: heatmap.renderPointCount,
        sourceBytes: source.byteLength,
        sourceGenerationMs,
        ingestionMs,
        initialFrameMs,
        baselineIntervals,
        frameIntervals,
        updateTimes,
        renderTimes,
        workTimes,
      }

      scene.destroy({ children: true })

      return result
    },
    { count: pointCount, frameCount: measuredFrames, motionPath: motion },
  )

  const baseline = summarize(report.baselineIntervals)
  const frame = summarize(report.frameIntervals)
  const update = summarize(report.updateTimes)
  const render = summarize(report.renderTimes)
  const work = summarize(report.workTimes)
  const dropThreshold = baseline.median * 1.5
  const droppedFrames = report.frameIntervals.filter(
    (value) => value > dropThreshold,
  ).length
  const droppedFrameRatio = droppedFrames / report.frameIntervals.length
  const output = {
    backend: report.backend,
    motion,
    pointCount: report.pointCount,
    renderPointCount: report.renderPointCount,
    sourceMiB: report.sourceBytes / 1024 / 1024,
    sourceGenerationMs: report.sourceGenerationMs,
    ingestionMs: report.ingestionMs,
    initialFrameMs: report.initialFrameMs,
    measuredFrames,
    nativeRefreshHz: 1000 / baseline.median,
    baselineFrameMs: baseline,
    interactionFrameMs: frame,
    layerUpdateMs: update,
    renderSubmitMs: render,
    mainThreadWorkMs: work,
    droppedFrames,
    droppedFrameRatio,
    nativeSmooth:
      frame.p95 <= dropThreshold &&
      droppedFrameRatio <= 0.01 &&
      work.p95 <= dropThreshold,
    browserErrors,
  }

  console.log(JSON.stringify(output, null, 2))

  if (
    report.backend !== backend ||
    report.pointCount !== pointCount ||
    report.renderPointCount !== pointCount ||
    browserErrors.length > 0
  ) {
    throw new Error(`interactive capacity contract failed: ${JSON.stringify(output)}`)
  }
} finally {
  await browser.close()
}
