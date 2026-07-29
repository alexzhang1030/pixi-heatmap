import puppeteer from "puppeteer-core"

import { CHROME } from "./lib/browser.mjs"

const docsUrl = process.env.DOCS_URL ?? "http://127.0.0.1:3000/#capacity"
const precision = process.env.GATHER_PRECISION ?? "high"

if (!["balanced", "high"].includes(precision)) {
  throw new Error(`unsupported gather precision: ${precision}`)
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
  await page.evaluate(() => {
    const button = [
      ...document.querySelectorAll('[data-testid="aggregate-backend"] button'),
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

  const report = await page.evaluate(async (accumulationPrecision) => {
    const hook = globalThis.__aggregateCapacity
    const { app } = hook
    const width = 640
    const height = 320
    const count = 300_000
    const source = new Float32Array(count * 3)

    hook.stop()
    app.ticker.stop()
    app.stage.removeChildren()

    for (let index = 0; index < count; index++) {
      const offset = index * 3
      const xHash = Math.imul(index ^ 0x9e3779b9, 1597334677) >>> 0
      const yHash = Math.imul(index ^ 0x85ebca6b, 3812015801) >>> 0

      source[offset] = (xHash / 4294967296) * width
      source[offset + 1] = (yHash / 4294967296) * height
      source[offset + 2] = 1
    }

    const statistics = {
      count,
      totalWeight: count,
      minWeight: 1,
      maxWeight: 1,
      geometricMeanWeight: 1,
    }
    const nextFrame = () =>
      new Promise((resolve) => requestAnimationFrame(resolve))

    async function decode(dataUrl) {
      const image = new Image()

      image.src = dataUrl
      await new Promise((resolve, reject) => {
        image.onload = resolve
        image.onerror = () => reject(new Error("extract image decode failed"))
      })
      const canvas = document.createElement("canvas")
      const context = canvas.getContext("2d", { willReadFrequently: true })

      if (!context) throw new Error("2d verification context is unavailable")
      canvas.width = image.naturalWidth
      canvas.height = image.naturalHeight
      context.drawImage(image, 0, 0)

      return context.getImageData(0, 0, canvas.width, canvas.height)
    }

    async function renderMode(mode) {
      const heatmap = new hook.heatmap.constructor({
        width,
        height,
        radius: 8,
        aggregation: false,
        worker: false,
        maxIntensity: 160,
        toneMapping: "linear",
        accumulationPrecision,
        webgpuDensity: mode,
        resolution: 1,
      })

      heatmap.position.set(
        Math.floor((app.screen.width - width) / 2),
        Math.floor((app.screen.height - height) / 2),
      )
      heatmap.setRawTrusted(source, statistics)
      app.stage.addChild(heatmap)
      heatmap.update(app.renderer)
      app.render()
      await app.renderer.gpu.device.queue.onSubmittedWorkDone()
      await nextFrame()

      const dataUrl = await app.renderer.extract.base64({
        target: app.stage,
        frame: app.screen,
        resolution: 1,
        antialias: false,
      })
      const image = await decode(dataUrl)
      const result = {
        mode,
        engine: heatmap.densityEngine,
        format: heatmap._format,
        gatherStats: { ...heatmap.webgpuGatherStats },
        image,
      }

      app.stage.removeChild(heatmap)
      heatmap.destroy()

      return result
    }

    const raster = await renderMode("raster")
    const gather = await renderMode("gather")
    const summarize = (image) => {
      let active = 0
      const channelTotals = [0, 0, 0, 0]

      for (let offset = 0; offset < image.data.length; offset += 4) {
        if (image.data[offset + 3] === 0) continue
        active++
        for (let channel = 0; channel < 4; channel++) {
          channelTotals[channel] += image.data[offset + channel]
        }
      }

      return {
        active,
        meanChannels: channelTotals.map((total) =>
          active > 0 ? total / active : 0,
        ),
      }
    }
    let activePixels = 0
    let changedPixels = 0
    let absoluteDifference = 0
    let maximumDifference = 0

    for (let offset = 0; offset < raster.image.data.length; offset += 4) {
      const active =
        raster.image.data[offset + 3] > 0 || gather.image.data[offset + 3] > 0

      if (!active) continue
      activePixels++
      let pixelChanged = false

      for (let channel = 0; channel < 4; channel++) {
        const difference = Math.abs(
          raster.image.data[offset + channel] -
            gather.image.data[offset + channel],
        )

        absoluteDifference += difference
        maximumDifference = Math.max(maximumDifference, difference)
        pixelChanged ||= difference > 0
      }
      if (pixelChanged) changedPixels++
    }

    return {
      backend: app.renderer.name,
      precision: accumulationPrecision,
      pointCount: count,
      raster: {
        engine: raster.engine,
        format: raster.format,
        image: summarize(raster.image),
      },
      gather: {
        engine: gather.engine,
        format: gather.format,
        stats: gather.gatherStats,
        image: summarize(gather.image),
      },
      activePixels,
      changedPixels,
      changedPixelRatio: changedPixels / Math.max(1, activePixels),
      meanChannelDifference: absoluteDifference / Math.max(1, activePixels * 4),
      maximumChannelDifference: maximumDifference,
    }
  }, precision)

  console.log(JSON.stringify(report, null, 2))

  if (browserErrors.length > 0) {
    throw new Error(`browser errors: ${browserErrors.join(" | ")}`)
  }
  const expectedFormat = precision === "high" ? "r32float" : "r16float"

  if (
    report.backend !== "webgpu" ||
    report.raster.engine !== "raster" ||
    report.gather.engine !== "gather" ||
    report.raster.format !== expectedFormat ||
    report.gather.format !== expectedFormat
  ) {
    throw new Error(`WebGPU gather contract failed: ${JSON.stringify(report)}`)
  }
  if (report.activePixels < 100_000) {
    throw new Error(`WebGPU gather field is sparse: ${report.activePixels}`)
  }
  if (
    precision === "high" &&
    (report.meanChannelDifference > 0.25 || report.maximumChannelDifference > 8)
  ) {
    throw new Error(
      `WebGPU gather residual exceeded budget: ${JSON.stringify(report)}`,
    )
  }

  console.log("WebGPU gather visual check: passed")
} finally {
  await browser.close()
}
