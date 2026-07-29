import puppeteer from "puppeteer-core"

import { CHROME } from "./lib/browser.mjs"

const backend = process.argv[2] ?? "webgl"
const benchmarkMode = process.argv[3] ?? "static"
const benchmarkTarget = Number.parseInt(process.argv[4] ?? "100000", 10)
const targetLabels = new Map([
  [100_000, "100k"],
  [250_000, "250k"],
  [500_000, "500k"],
  [1_000_000, "1M"],
  [2_000_000, "2M"],
  [4_000_000, "4M"],
])
const targetLabel = targetLabels.get(benchmarkTarget)
const docsUrl = process.env.DOCS_URL ?? "http://127.0.0.1:3000/#capacity"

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
page.setDefaultTimeout(120_000)
page.on("console", (message) => {
  if (
    message.type() === "error" &&
    !message.text().includes("`--localstorage-file` was provided without")
  ) {
    browserErrors.push(`[console] ${message.text()}`)
  }
})
page.on("pageerror", (caught) => {
  browserErrors.push(`[pageerror] ${caught.message}`)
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

function pixelDifference(first, second) {
  let heatPixels = 0
  let changedPixels = 0

  for (let offset = 0; offset < first.length; offset += 4) {
    const red = first[offset]
    const green = first[offset + 1]
    const blue = first[offset + 2]
    const delta =
      Math.abs(red - second[offset]) +
      Math.abs(green - second[offset + 1]) +
      Math.abs(blue - second[offset + 2])

    if (red > 80 || green > 100 || blue > 80) heatPixels++
    if (delta > 12) changedPixels++
  }

  return { heatPixels, changedPixels }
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
  await page.waitForFunction(() => globalThis.__capacity?.heatmap)

  if (backend === "webgpu") {
    await page.evaluate(() => {
      const button = [
        ...document.querySelectorAll('[data-testid="capacity-backend"] button'),
      ].find(
        (candidate) => candidate.textContent?.trim().toLowerCase() === "webgpu",
      )

      if (!button) throw new Error("WebGPU control is missing")
      button.click()
    })
    await page.waitForFunction(
      () =>
        globalThis.__capacity?.requestedBackend === "webgpu" &&
        globalThis.__capacity?.backend === "webgpu",
      { timeout: 60_000 },
    )
  }

  await page.evaluate(
    ({ mode, requestedTarget }) => {
      const modeButton = [
        ...document.querySelectorAll('[data-testid="capacity-mode"] button'),
      ].find((button) => button.textContent?.trim().toLowerCase() === mode)
      const targetButton = [
        ...document.querySelectorAll('[data-testid="capacity-target"] button'),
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
    ({ mode, target }) => {
      const hook = globalThis.__capacity

      return (
        hook?.mode === mode &&
        hook?.target === target &&
        hook.stats.samples >= 120 &&
        (hook.stats.status === "smooth" ||
          hook.stats.status === "limited") &&
        hook.sourcePoints === target &&
        hook.gpuSplats === target &&
        hook.heatmap.pointCount === target &&
        hook.heatmap.renderPointCount === target
      )
    },
    { timeout: 60_000 },
    { mode: benchmarkMode, target: benchmarkTarget },
  )

  const visibleCanvas = await page.$("#capacity canvas")

  if (!visibleCanvas) {
    throw new Error("interactive capacity canvas is missing")
  }

  const autoBefore = await page.evaluate(() => {
    const hook = globalThis.__capacity

    return {
      frame: hook.frame,
      scale: hook.scene.scale.x,
      x: hook.scene.position.x,
      y: hook.scene.position.y,
    }
  })
  const firstPixels = await screenshotPixels(visibleCanvas)

  await new Promise((resolve) => setTimeout(resolve, 500))

  const secondPixels = await screenshotPixels(visibleCanvas)
  const autoAfter = await page.evaluate(() => {
    const hook = globalThis.__capacity

    return {
      frame: hook.frame,
      scale: hook.scene.scale.x,
      x: hook.scene.position.x,
      y: hook.scene.position.y,
    }
  })
  const pixels = pixelDifference(firstPixels, secondPixels)

  await page.evaluate(() => {
    const manualButton = [
      ...document.querySelectorAll('[data-testid="capacity-camera"] button'),
    ].find(
      (button) => button.textContent?.trim().toLowerCase() === "manual camera",
    )

    if (!manualButton) throw new Error("manual camera control is missing")
    manualButton.click()

    const canvas = document.querySelector("#capacity canvas")
    const bounds = canvas.getBoundingClientRect()
    const clientX = bounds.left + bounds.width / 2
    const clientY = bounds.top + bounds.height / 2

    canvas.dispatchEvent(
      new WheelEvent("wheel", {
        bubbles: true,
        cancelable: true,
        clientX,
        clientY,
        ctrlKey: true,
        deltaY: -180,
      }),
    )
    canvas.dispatchEvent(
      new PointerEvent("pointerdown", {
        bubbles: true,
        cancelable: true,
        pointerId: 91,
        pointerType: "mouse",
        button: 1,
        buttons: 4,
        clientX,
        clientY,
      }),
    )
    canvas.dispatchEvent(
      new PointerEvent("pointermove", {
        bubbles: true,
        cancelable: true,
        pointerId: 91,
        pointerType: "mouse",
        button: 1,
        buttons: 4,
        clientX: clientX + 48,
        clientY: clientY + 24,
      }),
    )
    canvas.dispatchEvent(
      new PointerEvent("pointerup", {
        bubbles: true,
        cancelable: true,
        pointerId: 91,
        pointerType: "mouse",
        button: 1,
        clientX: clientX + 48,
        clientY: clientY + 24,
      }),
    )
  })

  await new Promise((resolve) => setTimeout(resolve, 150))

  const report = await page.evaluate(
    ({ autoBeforeTransform, autoAfterTransform }) => {
      const hook = globalThis.__capacity
      const scene = hook.scene

      return {
        backend: hook.backend,
        requestedBackend: hook.requestedBackend,
        mode: hook.mode,
        cameraMode: hook.cameraMode,
        status: hook.stats.status,
        target: hook.target,
        sourcePoints: hook.sourcePoints,
        gpuSplats: hook.gpuSplats,
        pointCount: hook.heatmap.pointCount,
        renderPointCount: hook.heatmap.renderPointCount,
        totalWeight: hook.heatmap.totalWeight,
        rawBytes: hook.stats.rawBytes,
        dynamicFrames: hook.dynamicFrames,
        frame: hook.frame,
        fps: hook.stats.fps,
        nativeHz: hook.stats.nativeHz,
        frameP95: hook.stats.frameP95,
        frameP99: hook.stats.frameP99,
        droppedFrameRatio: hook.stats.droppedFrameRatio,
        updateMs: hook.stats.updateMs,
        ingestionMs: hook.stats.ingestionMs,
        generationMs: hook.stats.generationMs,
        samples: hook.stats.samples,
        autoCameraMoved:
          Math.abs(
            autoAfterTransform.scale - autoBeforeTransform.scale,
          ) > 0.001 ||
          Math.abs(autoAfterTransform.x - autoBeforeTransform.x) > 0.5 ||
          Math.abs(autoAfterTransform.y - autoBeforeTransform.y) > 0.5,
        manualCameraMoved:
          Math.abs(scene.scale.x - autoAfterTransform.scale) > 0.001 ||
          Math.abs(scene.position.x - autoAfterTransform.x) > 0.5 ||
          Math.abs(scene.position.y - autoAfterTransform.y) > 0.5,
      }
    },
    {
      autoBeforeTransform: autoBefore,
      autoAfterTransform: autoAfter,
    },
  )

  await page.setViewport({ width: 320, height: 1000 })
  await page.evaluate(() =>
    document
      .querySelector("#capacity")
      ?.scrollIntoView({ block: "start", behavior: "instant" }),
  )
  await new Promise((resolve) => setTimeout(resolve, 250))

  const responsive = await page.evaluate(() => {
    const card = document.querySelector("#capacity .overflow-hidden")
    const mode = document.querySelector('[data-testid="capacity-mode-label"]')
    const status = document.querySelector(
      '[data-testid="capacity-status-label"]',
    )
    const controls = [
      document.querySelector('[data-testid="capacity-target"]'),
      document.querySelector('[data-testid="capacity-mode"]'),
      document.querySelector('[data-testid="capacity-camera"]'),
      document.querySelector('[data-testid="capacity-backend"]'),
    ]
    const cardBounds = card.getBoundingClientRect()
    const modeBounds = mode.getBoundingClientRect()
    const statusBounds = status.getBoundingClientRect()

    return {
      pageOverflow:
        document.documentElement.scrollWidth -
        document.documentElement.clientWidth,
      cardOverflow: card.scrollWidth - card.clientWidth,
      labelsSeparated: modeBounds.right <= statusBounds.left,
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
    ...pixels,
    responsive,
    browserErrors,
  }

  console.log(JSON.stringify(output, null, 2))

  if (
    report.backend !== backend ||
    report.requestedBackend !== backend ||
    report.mode !== benchmarkMode ||
    report.cameraMode !== "manual" ||
    report.target !== benchmarkTarget ||
    report.sourcePoints !== benchmarkTarget ||
    report.gpuSplats !== benchmarkTarget ||
    report.pointCount !== benchmarkTarget ||
    report.renderPointCount !== benchmarkTarget ||
    report.totalWeight !== benchmarkTarget ||
    report.rawBytes !== benchmarkTarget * 12 ||
    report.frame <= autoBefore.frame ||
    !report.autoCameraMoved ||
    !report.manualCameraMoved ||
    pixels.heatPixels < 100 ||
    pixels.changedPixels < 100
  ) {
    throw new Error(
      `interactive capacity contract failed: ${JSON.stringify(output)}`,
    )
  }
  if (
    (benchmarkMode === "static" && report.dynamicFrames !== 0) ||
    (benchmarkMode === "dynamic" && report.dynamicFrames < 1) ||
    report.samples < 120 ||
    !Number.isFinite(report.fps) ||
    !Number.isFinite(report.nativeHz) ||
    !Number.isFinite(report.frameP95) ||
    !Number.isFinite(report.frameP99) ||
    !Number.isFinite(report.droppedFrameRatio) ||
    !Number.isFinite(report.updateMs) ||
    !Number.isFinite(report.ingestionMs) ||
    !Number.isFinite(report.generationMs) ||
    report.fps <= 0 ||
    report.nativeHz <= 0 ||
    report.frameP95 <= 0 ||
    report.frameP99 <= 0
  ) {
    throw new Error(
      `interactive capacity metrics failed: ${JSON.stringify(output)}`,
    )
  }
  if (
    responsive.pageOverflow !== 0 ||
    responsive.cardOverflow !== 0 ||
    !responsive.labelsSeparated ||
    !responsive.controlsInside
  ) {
    throw new Error(
      `interactive capacity responsive contract failed: ${JSON.stringify(responsive)}`,
    )
  }
  if (browserErrors.length > 0) {
    throw new Error(`browser errors: ${browserErrors.join(" | ")}`)
  }
} finally {
  await browser.close()
}
