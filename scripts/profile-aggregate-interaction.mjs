import puppeteer from "puppeteer-core"

import { CHROME } from "./lib/browser.mjs"

const backend = process.argv[2] ?? "webgl"
const recordCount = Number.parseInt(process.argv[3] ?? "100000000", 10)
const measuredFrames = Number.parseInt(process.argv[4] ?? "240", 10)
const batchSize = Number.parseInt(process.argv[5] ?? "1000000", 10)
const cellSize = Number.parseFloat(process.argv[6] ?? "2")
const docsUrl = process.env.DOCS_URL ?? "http://127.0.0.1:3000/#capacity"

if (backend !== "webgl" && backend !== "webgpu") {
  throw new Error(`unsupported backend: ${backend}`)
}
if (
  !Number.isSafeInteger(recordCount) ||
  recordCount < 1 ||
  recordCount > 1_000_000_000
) {
  throw new Error(`records must be between 1 and 1,000,000,000`)
}
if (
  !Number.isSafeInteger(batchSize) ||
  batchSize < 1 ||
  batchSize > 2_000_000
) {
  throw new Error(`batch size must be between 1 and 2,000,000`)
}
if (!Number.isSafeInteger(measuredFrames) || measuredFrames < 30) {
  throw new Error(`measured frames must be an integer of at least 30`)
}
if (!Number.isFinite(cellSize) || cellSize <= 0) {
  throw new Error(`cell size must be a positive finite number`)
}

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: "new",
  protocolTimeout: 10 * 60 * 1_000,
  args: ["--enable-unsafe-webgpu", "--window-size=1280,1000"],
})
const page = await browser.newPage()
const browserErrors = []

await page.setViewport({ width: 1280, height: 1000 })
page.setDefaultTimeout(120_000)
page.on("console", (message) => {
  if (message.text().startsWith("[aggregate-progress]")) {
    process.stderr.write(`${message.text()}\n`)

    return
  }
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
      .querySelector("#capacity")
      ?.scrollIntoView({ block: "center", behavior: "instant" }),
  )
  await page.waitForFunction(() => globalThis.__aggregateCapacity?.heatmap)

  if (backend === "webgpu") {
    await page.evaluate(() => {
      const button = [
        ...document.querySelectorAll(
          '[data-testid="aggregate-backend"] button',
        ),
      ].find(
        (candidate) => candidate.textContent?.trim().toLowerCase() === "webgpu",
      )

      if (!button) throw new Error("WebGPU control is missing")
      button.click()
    })
    await page.waitForFunction(
      () =>
        globalThis.__aggregateCapacity?.requestedBackend === "webgpu" &&
        globalThis.__aggregateCapacity?.backend === "webgpu",
      { timeout: 60_000 },
    )
  }

  const report = await page.evaluate(
    async ({
      totalRecords,
      frameCount,
      recordsPerBatch,
      aggregationCellSize,
    }) => {
      const WORLD_WIDTH = 720
      const WORLD_HEIGHT = 380
      const KERNEL_RADIUS = 8
      const MIN_ZOOM = 0.6
      const MAX_ZOOM = 6
      const CLUSTER_X = [0.5, 0.22, 0.34, 0.46, 0.62, 0.76, 0.35, 0.68]
      const CLUSTER_Y = [0.5, 0.28, 0.66, 0.34, 0.7, 0.42, 0.8, 0.2]
      const CLUSTER_RADIUS_X = [64, 82, 56, 76, 68, 54, 46, 48]
      const CLUSTER_RADIUS_Y = [42, 36, 58, 44, 54, 40, 34, 32]
      const hook = globalThis.__aggregateCapacity
      const { app } = hook
      const renderer = app.renderer

      hook.stop()
      app.ticker.stop()
      for (const child of app.stage.children) child.renderable = false

      const scene = new hook.heatmap.parent.constructor()
      const baseScale = Math.min(
        app.screen.width / WORLD_WIDTH,
        app.screen.height / WORLD_HEIGHT,
      )
      const baseMaxIntensity = Math.max(64, totalRecords / 1_000)

      scene.pivot.set(WORLD_WIDTH / 2, WORLD_HEIGHT / 2)
      scene.position.set(app.screen.width / 2, app.screen.height / 2)
      scene.scale.set(baseScale)
      scene.renderable = true

      const heatmap = new hook.heatmap.constructor({
        width: WORLD_WIDTH,
        height: WORLD_HEIGHT,
        radius: KERNEL_RADIUS,
        minZoom: baseScale * MIN_ZOOM,
        maxZoom: baseScale * MAX_ZOOM,
        aggregation: false,
        aggregationCellSize,
        pointStorage: "aggregate",
        worker: false,
        maxIntensity: baseMaxIntensity,
        toneMapping: "adaptive",
        accumulationPrecision: "balanced",
        resolution: 1,
      })
      const source = new Float32Array(
        Math.min(recordsPerBatch, totalRecords) * 3,
      )
      let generatedRecords = 0
      let generationMs = 0
      let ingestionMs = 0
      let batches = 0
      const preparationStartedAt = performance.now()

      while (generatedRecords < totalRecords) {
        const count = Math.min(recordsPerBatch, totalRecords - generatedRecords)
        const generationStartedAt = performance.now()

        for (let index = 0; index < count; index++) {
          const globalIndex = generatedRecords + index
          const integer = globalIndex >>> 0
          const xHash = Math.imul(integer ^ 0x9e3779b9, 1_597_334_677) >>> 0
          const yHash = Math.imul(integer ^ 0x85ebca6b, 3_812_015_801) >>> 0
          const offset = index * 3

          if ((integer & 3) === 0) {
            const cluster = (integer >>> 2) & 7
            const xTriangle =
              ((xHash & 0xffff) + ((xHash >>> 16) & 0xffff)) / 65_535 - 1
            const yTriangle =
              ((yHash & 0xffff) + ((yHash >>> 16) & 0xffff)) / 65_535 - 1

            source[offset] =
              WORLD_WIDTH * CLUSTER_X[cluster] +
              xTriangle * CLUSTER_RADIUS_X[cluster]
            source[offset + 1] =
              WORLD_HEIGHT * CLUSTER_Y[cluster] +
              yTriangle * CLUSTER_RADIUS_Y[cluster]
          } else {
            source[offset] = (xHash / 4_294_967_296) * WORLD_WIDTH
            source[offset + 1] =
              (yHash / 4_294_967_296) * WORLD_HEIGHT
          }
          source[offset + 2] = 1
        }
        generationMs += performance.now() - generationStartedAt

        const ingestionStartedAt = performance.now()

        heatmap.addPoints(source, count)
        ingestionMs += performance.now() - ingestionStartedAt
        generatedRecords += count
        batches++
        if (batches % 1_000 === 0 && generatedRecords < totalRecords) {
          const elapsedSeconds =
            (performance.now() - preparationStartedAt) / 1_000
          const throughput = generatedRecords / elapsedSeconds
          const remainingSeconds =
            (totalRecords - generatedRecords) / throughput

          console.log(
            `[aggregate-progress] ${generatedRecords}/${totalRecords} records, ${throughput.toFixed(0)} records/s, ${remainingSeconds.toFixed(1)}s remaining`,
          )
        }
      }

      scene.addChild(heatmap)
      app.stage.addChild(scene)

      const firstFrameStartedAt = performance.now()

      heatmap.update(renderer)
      app.render()
      if (renderer.type === 2) {
        await renderer.gpu.device.queue.onSubmittedWorkDone()
      } else {
        renderer.gl.finish()
      }
      const firstFrameMs = performance.now() - firstFrameStartedAt
      const preparationMs = performance.now() - preparationStartedAt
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
        const scaleFactor = Math.exp(
          Math.log(MIN_ZOOM) +
            zoomProgress * (Math.log(MAX_ZOOM) - Math.log(MIN_ZOOM)),
        )

        scene.scale.set(baseScale * scaleFactor)
        scene.position.set(
          app.screen.width / 2 + Math.sin(phase * 0.73) * 110,
          app.screen.height / 2 + Math.cos(phase * 0.51) * 60,
        )
        heatmap.setMaxIntensity(
          baseMaxIntensity / Math.max(scaleFactor * scaleFactor, 1e-4),
        )

        const workStartedAt = performance.now()
        const updateStartedAt = performance.now()

        heatmap.update(renderer)
        const afterUpdate = performance.now()

        app.render()
        const afterRender = performance.now()

        updateTimes.push(afterUpdate - updateStartedAt)
        renderTimes.push(afterRender - afterUpdate)
        workTimes.push(afterRender - workStartedAt)
      }

      if (renderer.type === 2) {
        await renderer.gpu.device.queue.onSubmittedWorkDone()
      } else {
        renderer.gl.finish()
      }

      const result = {
        backend: renderer.type === 2 ? "webgpu" : "webgl",
        generatedRecords,
        pointCount: heatmap.pointCount,
        totalWeight: heatmap.totalWeight,
        renderPointCount: heatmap.renderPointCount,
        aggregateStorageBytes: heatmap.aggregateStorageBytes,
        sourceBatchBytes: source.byteLength,
        batches,
        generationMs,
        ingestionMs,
        preparationMs,
        firstFrameMs,
        baselineIntervals,
        frameIntervals,
        updateTimes,
        renderTimes,
        workTimes,
      }

      scene.destroy({ children: true })

      return result
    },
    {
      totalRecords: recordCount,
      frameCount: measuredFrames,
      recordsPerBatch: batchSize,
      aggregationCellSize: cellSize,
    },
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
    mode: "actual-unit-record aggregate",
    distribution: "75% uniform + 25% clustered",
    kernelRadiusPx: 8,
    zoomRange: [0.6, 6],
    cellSize,
    requestedRecords: recordCount,
    processedRecords: report.generatedRecords,
    pointCount: report.pointCount,
    totalWeight: report.totalWeight,
    renderPointCount: report.renderPointCount,
    batches: report.batches,
    reusableBatchMiB: report.sourceBatchBytes / 1024 / 1024,
    aggregateStorageMiB: report.aggregateStorageBytes / 1024 / 1024,
    generationMs: report.generationMs,
    ingestionMs: report.ingestionMs,
    preparationMs: report.preparationMs,
    ingestionRecordsPerSecond:
      report.generatedRecords / (report.ingestionMs / 1_000),
    endToEndRecordsPerSecond:
      report.generatedRecords / (report.preparationMs / 1_000),
    firstFrameMs: report.firstFrameMs,
    measuredFrames,
    nativeRefreshHz: 1_000 / baseline.median,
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
    report.generatedRecords !== recordCount ||
    report.pointCount !== recordCount ||
    report.totalWeight !== recordCount ||
    report.renderPointCount < 1 ||
    report.renderPointCount > recordCount ||
    browserErrors.length > 0
  ) {
    throw new Error(
      `aggregate interaction contract failed: ${JSON.stringify(output)}`,
    )
  }
} finally {
  await browser.close()
}
