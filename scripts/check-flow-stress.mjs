import puppeteer from "puppeteer-core"

import { CHROME } from "./lib/browser.mjs"

const backend = process.argv[2] ?? "webgl"
const benchmarkMode = process.argv[3] ?? "dynamic"
const benchmarkTarget = Number.parseInt(process.argv[4] ?? "100000000000", 10)
const targets = new Map([
  [1_000_000, "1M"],
  [100_000_000, "100M"],
  [1_000_000_000, "1B"],
  [100_000_000_000, "100B"],
])
const targetLabel = targets.get(benchmarkTarget)
const representativesPerBatch = 250_000
const staticBatchLimit = 16
const staticBatchCount = Math.min(
  staticBatchLimit,
  Math.ceil(benchmarkTarget / representativesPerBatch),
)
const expectedPointCount =
  benchmarkMode === "static"
    ? staticBatchCount * representativesPerBatch
    : representativesPerBatch
const expectedStatus = benchmarkMode === "static" ? "ready" : "running"
const docsUrl = process.env.DOCS_URL ?? "http://127.0.0.1:3000/#stress"

if (backend !== "webgl" && backend !== "webgpu") {
  throw new Error(`unsupported backend: ${backend}`)
}
if (benchmarkMode !== "static" && benchmarkMode !== "dynamic") {
  throw new Error(`unsupported benchmark mode: ${benchmarkMode}`)
}
if (!targetLabel) {
  throw new Error(`unsupported benchmark target: ${benchmarkTarget}`)
}

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: "new",
  args: ["--enable-unsafe-webgpu", "--window-size=1280,1000"],
})
const page = await browser.newPage()
const browserErrors = []

await page.setViewport({ width: 1280, height: 1000 })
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

async function screenshotPixels(element) {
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

    return [...context.getImageData(0, 0, canvas.width, canvas.height).data]
  }, base64)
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
  await page.waitForFunction(() => globalThis.__stress?.heatmap, {
    timeout: 60_000,
  })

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

  const initialFrame = await page.evaluate(() => globalThis.__stress.frame)

  await page.evaluate(
    ({ mode, requestedTarget }) => {
      const modeButton = [
        ...document.querySelectorAll('[data-testid="stress-mode"] button'),
      ].find((button) => button.textContent?.trim().toLowerCase() === mode)
      const targetButton = [
        ...document.querySelectorAll('[data-testid="stress-target"] button'),
      ].find((button) => button.textContent?.trim() === requestedTarget)

      if (!modeButton || !targetButton) {
        throw new Error("benchmark mode or target control is missing")
      }
      modeButton.click()
      targetButton.click()
    },
    { mode: benchmarkMode, requestedTarget: targetLabel },
  )

  await page.waitForFunction(
    ({ mode, target, pointCount, status, firstFrame }) => {
      const hook = globalThis.__stress

      return (
        hook?.mode === mode &&
        hook?.target === target &&
        hook?.backend &&
        hook.frame >= firstFrame + 5 &&
        hook.stats.status === status &&
        hook.represented === target &&
        hook.heatmap.totalWeight === target &&
        hook.heatmap.pointCount === pointCount &&
        hook.retainedNodes > 0
      )
    },
    {
      timeout: 20_000,
    },
    {
      mode: benchmarkMode,
      target: benchmarkTarget,
      pointCount: expectedPointCount,
      status: expectedStatus,
      firstFrame: initialFrame,
    },
  )

  await new Promise((resolve) => setTimeout(resolve, 250))

  const visibleCanvas = await page.$("#stress canvas")

  if (!visibleCanvas) {
    throw new Error("flow stress canvas is missing")
  }

  const firstPixels = await screenshotPixels(visibleCanvas)

  await new Promise((resolve) => setTimeout(resolve, 350))

  const secondPixels = await screenshotPixels(visibleCanvas)
  let heatPixels = 0
  let changedPixels = 0

  for (let offset = 0; offset < firstPixels.length; offset += 4) {
    const red = firstPixels[offset]
    const green = firstPixels[offset + 1]
    const blue = firstPixels[offset + 2]
    const delta =
      Math.abs(red - secondPixels[offset]) +
      Math.abs(green - secondPixels[offset + 1]) +
      Math.abs(blue - secondPixels[offset + 2])

    if (red > 80 || green > 100 || blue > 80) heatPixels++
    if (delta > 12) changedPixels++
  }

  const report = await page.evaluate(async () => {
    const hook = globalThis.__stress
    const before = hook.frame

    await new Promise((resolve) => setTimeout(resolve, 500))

    const dataUrl = await hook.app.renderer.extract.base64(hook.heatmap)
    const image = new Image()

    image.src = dataUrl
    await new Promise((resolve, reject) => {
      image.onload = resolve
      image.onerror = reject
    })

    const canvas = document.createElement("canvas")
    const context = canvas.getContext("2d", { willReadFrequently: true })

    canvas.width = image.naturalWidth
    canvas.height = image.naturalHeight
    context.drawImage(image, 0, 0)

    const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data
    let activePixels = 0

    for (let offset = 3; offset < pixels.length; offset += 4) {
      if (pixels[offset] > 8) activePixels++
    }

    return {
      backend: hook.backend,
      requestedBackend: hook.requestedBackend,
      mode: hook.mode,
      status: hook.stats.status,
      target: hook.target,
      represented: hook.represented,
      pointCount: hook.heatmap.pointCount,
      totalWeight: hook.heatmap.totalWeight,
      preparedRecords: hook.preparedRecords,
      retainedNodes: hook.retainedNodes,
      renderPointCount: hook.heatmap.renderPointCount,
      retainedMiB: hook.stats.retainedMiB,
      frameBefore: before,
      frameAfter: hook.frame,
      fps: hook.stats.fps,
      updateMs: hook.stats.updateMs,
      generationMs: hook.stats.generationMs,
      recordsPerSecond: hook.stats.recordsPerSecond,
      activePixels,
    }
  })

  await page.setViewport({ width: 320, height: 1000 })
  await page.evaluate(() =>
    document
      .querySelector("#stress")
      ?.scrollIntoView({ block: "start", behavior: "instant" }),
  )
  await new Promise((resolve) => setTimeout(resolve, 250))

  const responsive = await page.evaluate(() => {
    const card = document.querySelector("#stress .overflow-hidden")
    const mode = document.querySelector('[data-testid="stress-mode-label"]')
    const active = document.querySelector('[data-testid="stress-active-label"]')
    const controls = [
      document.querySelector('[data-testid="stress-target"]'),
      document.querySelector('[data-testid="stress-mode"]'),
      document.querySelector('[data-testid="stress-backend"]'),
    ]
    const cardBounds = card.getBoundingClientRect()
    const modeBounds = mode.getBoundingClientRect()
    const activeBounds = active.getBoundingClientRect()

    return {
      pageOverflow:
        document.documentElement.scrollWidth -
        document.documentElement.clientWidth,
      cardOverflow: card.scrollWidth - card.clientWidth,
      labelsSeparated: modeBounds.right <= activeBounds.left,
      controlsInside: controls.every((control) => {
        const bounds = control.getBoundingClientRect()

        return (
          bounds.left >= cardBounds.left && bounds.right <= cardBounds.right
        )
      }),
    }
  })
  const output = {
    ...report,
    visibleHeatPixels: heatPixels,
    changedPixels,
    responsive,
    browserErrors,
  }

  console.log(JSON.stringify(output, null, 2))

  if (
    report.backend !== backend ||
    report.requestedBackend !== backend ||
    report.mode !== benchmarkMode ||
    report.status !== expectedStatus ||
    report.target !== benchmarkTarget ||
    report.represented !== benchmarkTarget ||
    report.totalWeight !== benchmarkTarget ||
    report.pointCount !== expectedPointCount ||
    (benchmarkMode === "static" &&
      report.preparedRecords !== expectedPointCount) ||
    (benchmarkMode === "dynamic" &&
      report.preparedRecords < expectedPointCount) ||
    report.renderPointCount !== report.retainedNodes ||
    report.retainedNodes < 1_000 ||
    report.retainedNodes > 100_000 ||
    report.retainedMiB <= 0 ||
    report.retainedMiB > 8 ||
    report.frameAfter <= report.frameBefore ||
    report.activePixels < 1_000 ||
    heatPixels < 1_000 ||
    (benchmarkMode === "static" && changedPixels > 100) ||
    (benchmarkMode === "dynamic" && changedPixels < 100)
  ) {
    throw new Error(`flow stress contract failed: ${JSON.stringify(output)}`)
  }
  if (
    !Number.isFinite(report.updateMs) ||
    !Number.isFinite(report.generationMs) ||
    !Number.isFinite(report.fps) ||
    !Number.isFinite(report.recordsPerSecond) ||
    report.updateMs > 250 ||
    report.generationMs > 250 ||
    report.fps < 5 ||
    report.recordsPerSecond <= 0
  ) {
    throw new Error(`flow stress timing stalled: ${JSON.stringify(report)}`)
  }
  if (
    responsive.pageOverflow !== 0 ||
    responsive.cardOverflow !== 0 ||
    !responsive.labelsSeparated ||
    !responsive.controlsInside
  ) {
    throw new Error(
      `flow stress responsive contract failed: ${JSON.stringify(responsive)}`,
    )
  }
  if (browserErrors.length > 0) {
    throw new Error(`browser errors: ${browserErrors.join(" | ")}`)
  }
} finally {
  await browser.close()
}
