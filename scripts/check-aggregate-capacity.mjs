import puppeteer from "puppeteer-core"

import { CHROME } from "./lib/browser.mjs"

const backend = process.argv[2] ?? "webgl"
const target = Number.parseInt(process.argv[3] ?? "1000000", 10)
const targetLabels = new Map([
  [1_000_000, "1M"],
  [100_000_000, "100M"],
  [1_000_000_000, "1B"],
])
const targetLabel = targetLabels.get(target)
const docsUrl = process.env.DOCS_URL ?? "http://127.0.0.1:3000/#capacity"

if (backend !== "webgl" && backend !== "webgpu") {
  throw new Error(`unsupported backend: ${backend}`)
}
if (!targetLabel) {
  throw new Error(`unsupported aggregate target: ${target}`)
}

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: "new",
  args: ["--enable-unsafe-webgpu", "--window-size=1280,1100"],
})
const page = await browser.newPage()
const browserErrors = []

await page.setViewport({ width: 1280, height: 1100 })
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

async function heatPixelCount(element) {
  const base64 = await element.screenshot({ encoding: "base64" })

  return page.evaluate(async (encoded) => {
    const image = new Image()

    image.src = `data:image/png;base64,${encoded}`
    await new Promise((resolve, reject) => {
      image.onload = resolve
      image.onerror = reject
    })

    const canvas = document.createElement("canvas")
    const context = canvas.getContext("2d", { willReadFrequently: true })

    canvas.width = image.naturalWidth
    canvas.height = image.naturalHeight
    context.drawImage(image, 0, 0)

    const pixels = context.getImageData(
      0,
      0,
      canvas.width,
      canvas.height,
    ).data
    let populated = 0

    for (let offset = 0; offset < pixels.length; offset += 4) {
      if (
        pixels[offset] > 80 ||
        pixels[offset + 1] > 100 ||
        pixels[offset + 2] > 80
      ) {
        populated++
      }
    }

    return populated
  }, base64)
}

try {
  await page.goto(docsUrl, {
    waitUntil: "domcontentloaded",
    timeout: 60_000,
  })
  await page.evaluate(() =>
    document
      .querySelector('[data-testid="aggregate-capacity-card"]')
      ?.scrollIntoView({ block: "center", behavior: "instant" }),
  )
  await page.waitForFunction(() => globalThis.__aggregateCapacity?.heatmap)
  await page.evaluate(() => globalThis.__capacity?.app.ticker.stop())

  if (backend === "webgpu") {
    await page.evaluate(() => {
      const button = [
        ...document.querySelectorAll(
          '[data-testid="aggregate-backend"] button',
        ),
      ].find(
        (candidate) => candidate.textContent?.trim().toLowerCase() === "webgpu",
      )

      if (!button) throw new Error("aggregate WebGPU control is missing")
      button.click()
    })
    await page.waitForFunction(
      () =>
        globalThis.__aggregateCapacity?.requestedBackend === "webgpu" &&
        globalThis.__aggregateCapacity?.backend === "webgpu",
      { timeout: 60_000 },
    )
  }

  await page.evaluate(() =>
    document
      .querySelector('[data-testid="aggregate-capacity-card"]')
      ?.scrollIntoView({ block: "center", behavior: "instant" }),
  )
  await page.waitForFunction(
    () => (globalThis.__aggregateCapacity?.frame ?? 0) > 0,
    { timeout: 60_000 },
  )

  await page.evaluate((requestedTarget) => {
    const hook = globalThis.__aggregateCapacity

    hook.stop()
    hook.setTarget(requestedTarget)
    hook.run()
  }, target)
  const readyDeadline = Date.now() + 120_000
  let preparationState
  let preparationPoll = 0

  while (Date.now() < readyDeadline) {
    preparationState = await page.evaluate((requestedTarget) => {
      const hook = globalThis.__aggregateCapacity

      return {
        ready:
          hook?.target === requestedTarget &&
          hook.stats.status === "ready" &&
          hook.stats.samples >= 120 &&
          hook.stats.processedRecords === requestedTarget &&
          hook.heatmap.pointCount === requestedTarget &&
          hook.heatmap.totalWeight === requestedTarget &&
          hook.heatmap.renderPointCount > 0,
        status: hook?.stats.status,
        processedRecords: hook?.stats.processedRecords,
        pointCount: hook?.heatmap.pointCount,
        totalWeight: hook?.heatmap.totalWeight,
        renderPointCount: hook?.heatmap.renderPointCount,
        samples: hook?.stats.samples,
        frame: hook?.frame,
      }
    }, target)
    if (preparationState.ready) break
    if (preparationState.status === "stopped") {
      throw new Error(
        `aggregate preparation stopped: ${JSON.stringify(preparationState)}`,
      )
    }
    if (preparationPoll % 10 === 0) {
      process.stderr.write(
        `[aggregate-check] ${JSON.stringify(preparationState)}\n`,
      )
    }
    preparationPoll++

    await new Promise((resolve) => setTimeout(resolve, 500))
  }
  if (!preparationState?.ready) {
    throw new Error(
      `aggregate preparation timed out: ${JSON.stringify(preparationState)}`,
    )
  }

  const canvas = await page.$(
    '[data-testid="aggregate-capacity-card"] canvas',
  )
  const card = await page.$('[data-testid="aggregate-capacity-card"]')

  if (!canvas || !card) {
    throw new Error("aggregate capacity card or canvas is missing")
  }
  if (process.env.SCREENSHOT_PATH) {
    await card.screenshot({ path: process.env.SCREENSHOT_PATH })
  }

  const populatedPixels = await heatPixelCount(canvas)
  const before = await page.evaluate(() => {
    const hook = globalThis.__aggregateCapacity

    return {
      frame: hook.frame,
      scale: hook.scene.scale.x,
      x: hook.scene.position.x,
      y: hook.scene.position.y,
    }
  })

  await new Promise((resolve) => setTimeout(resolve, 500))

  const after = await page.evaluate(() => {
    const hook = globalThis.__aggregateCapacity

    return {
      frame: hook.frame,
      scale: hook.scene.scale.x,
      x: hook.scene.position.x,
      y: hook.scene.position.y,
    }
  })
  const report = await page.evaluate(
    ({ beforeTransform, afterTransform }) => {
      const hook = globalThis.__aggregateCapacity

      hook.setCameraMode("manual")
      hook.camera.zoomBy(
        1.25,
        hook.app.screen.width / 2,
        hook.app.screen.height / 2,
      )
      hook.camera.panBy(42, 18)

      return {
        backend: hook.backend,
        requestedBackend: hook.requestedBackend,
        cameraMode: hook.cameraMode,
        target: hook.target,
        selectedTarget: hook.selectedTarget,
        processedRecords: hook.stats.processedRecords,
        pointCount: hook.heatmap.pointCount,
        totalWeight: hook.heatmap.totalWeight,
        renderPointCount: hook.heatmap.renderPointCount,
        aggregateStorageBytes: hook.heatmap.aggregateStorageBytes,
        status: hook.stats.status,
        samples: hook.stats.samples,
        fps: hook.stats.fps,
        nativeHz: hook.stats.nativeHz,
        frameP95: hook.stats.frameP95,
        frameP99: hook.stats.frameP99,
        droppedFrameRatio: hook.stats.droppedFrameRatio,
        updateMs: hook.stats.updateMs,
        preparationMs: hook.stats.preparationMs,
        throughput: hook.stats.throughput,
        autoCameraMoved:
          afterTransform.frame > beforeTransform.frame &&
          (Math.abs(afterTransform.scale - beforeTransform.scale) > 0.001 ||
            Math.abs(afterTransform.x - beforeTransform.x) > 0.5 ||
            Math.abs(afterTransform.y - beforeTransform.y) > 0.5),
        manualCameraMoved:
          Math.abs(hook.scene.scale.x - afterTransform.scale) > 0.001 ||
          Math.abs(hook.scene.position.x - afterTransform.x) > 0.5 ||
          Math.abs(hook.scene.position.y - afterTransform.y) > 0.5,
      }
    },
    { beforeTransform: before, afterTransform: after },
  )

  await page.setViewport({ width: 320, height: 1100 })
  await page.evaluate(() =>
    document
      .querySelector('[data-testid="aggregate-capacity-card"]')
      ?.scrollIntoView({ block: "start", behavior: "instant" }),
  )
  await new Promise((resolve) => setTimeout(resolve, 250))

  const responsive = await page.evaluate(() => {
    const card = document.querySelector(
      '[data-testid="aggregate-capacity-card"]',
    )
    const bounds = card.getBoundingClientRect()
    const controls = [
      document.querySelector('[data-testid="aggregate-target"]'),
      document.querySelector('[data-testid="aggregate-camera"]'),
      document.querySelector('[data-testid="aggregate-backend"]'),
    ]

    return {
      pageOverflow:
        document.documentElement.scrollWidth -
        document.documentElement.clientWidth,
      cardOverflow: card.scrollWidth - card.clientWidth,
      controlsInside: controls.every((control) => {
        const controlBounds = control.getBoundingClientRect()

        return (
          controlBounds.left >= bounds.left &&
          controlBounds.right <= bounds.right
        )
      }),
    }
  })
  const output = {
    ...report,
    populatedPixels,
    responsive,
    browserErrors,
  }

  console.log(JSON.stringify(output, null, 2))

  if (
    report.backend !== backend ||
    report.requestedBackend !== backend ||
    report.cameraMode !== "manual" ||
    report.target !== target ||
    report.selectedTarget !== target ||
    report.processedRecords !== target ||
    report.pointCount !== target ||
    report.totalWeight !== target ||
    report.renderPointCount < 1 ||
    report.renderPointCount > 70_000 ||
    report.aggregateStorageBytes <= 0 ||
    report.status !== "ready" ||
    report.samples < 120 ||
    report.fps <= 0 ||
    report.nativeHz <= 0 ||
    report.frameP95 <= 0 ||
    report.frameP99 <= 0 ||
    report.preparationMs <= 0 ||
    report.throughput <= 0 ||
    !report.autoCameraMoved ||
    !report.manualCameraMoved ||
    populatedPixels < 100 ||
    responsive.pageOverflow !== 0 ||
    responsive.cardOverflow !== 0 ||
    !responsive.controlsInside ||
    browserErrors.length > 0
  ) {
    throw new Error(
      `aggregate capacity contract failed: ${JSON.stringify(output)}`,
    )
  }
} finally {
  await browser.close()
}
