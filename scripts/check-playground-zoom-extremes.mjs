import puppeteer from "puppeteer-core"

import { CHROME } from "./lib/browser.mjs"

const requestedBackend = process.argv[2] ?? "webgl"

if (requestedBackend !== "webgl" && requestedBackend !== "webgpu") {
  throw new Error(`unsupported backend: ${requestedBackend}`)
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

try {
  await page.goto("http://127.0.0.1:3000/", {
    waitUntil: "domcontentloaded",
    timeout: 60_000,
  })
  await page.waitForFunction(() => globalThis.__playground?.heatmap, {
    timeout: 60_000,
  })
  await page.evaluate(() => {
    document
      .querySelector("#playground")
      ?.scrollIntoView({ block: "start", behavior: "instant" })
  })

  const report = await page.evaluate(async (backendName) => {
    const selectBackend = async () => {
      const playground = globalThis.__playground

      if (playground.backend === backendName) return

      const previousUid = playground.heatmap.uid
      const button = [...document.querySelectorAll("#playground button")].find(
        (candidate) =>
          candidate.textContent?.trim().toLowerCase() === backendName,
      )

      if (!(button instanceof HTMLButtonElement)) {
        throw new Error(`missing ${backendName} backend button`)
      }
      button.click()

      const deadline = performance.now() + 30_000

      while (performance.now() < deadline) {
        const current = globalThis.__playground

        if (
          current?.backend === backendName &&
          current.heatmap.uid !== previousUid
        ) {
          return
        }
        await new Promise((resolve) => setTimeout(resolve, 25))
      }
      throw new Error(`${backendName} backend timed out`)
    }

    await selectBackend()

    const adaptiveInput = [...document.querySelectorAll("#playground label")]
      .find(
        (label) =>
          label.textContent?.trim().toLowerCase() === "adaptive resolution",
      )
      ?.querySelector('input[type="checkbox"]')

    if (adaptiveInput instanceof HTMLInputElement && adaptiveInput.checked) {
      const previousUid = globalThis.__playground.heatmap.uid

      adaptiveInput.click()

      const deadline = performance.now() + 30_000

      while (performance.now() < deadline) {
        const current = globalThis.__playground

        if (current?.heatmap && current.heatmap.uid !== previousUid) break
        await new Promise((resolve) => setTimeout(resolve, 25))
      }
    }

    const nextFrame = () =>
      new Promise((resolve) => requestAnimationFrame(resolve))
    const settle = async () => {
      const deadline = performance.now() + 10_000
      let quietFrames = 0

      while (performance.now() < deadline && quietFrames < 3) {
        await nextFrame()

        const heatmap = globalThis.__playground.heatmap
        const busy =
          heatmap._store.count === 0 ||
          heatmap._autoMaxSourceCount === 0 ||
          heatmap._aggregationZoomPending ||
          heatmap._fullAggregationPending ||
          heatmap._appendsSinceSync ||
          heatmap._autoMaxZoomPending ||
          heatmap._autoMaxTransitionEndAt > 0 ||
          heatmap._fullSplatNeeded

        quietFrames = busy ? 0 : quietFrames + 1
      }
    }
    const analyze = async (dataUrl) => {
      const image = new Image()

      await new Promise((resolve, reject) => {
        image.onload = resolve
        image.onerror = () => reject(new Error("extract image decode failed"))
        image.src = dataUrl
      })

      const canvas = document.createElement("canvas")

      canvas.width = image.naturalWidth
      canvas.height = image.naturalHeight

      const context = canvas.getContext("2d", { willReadFrequently: true })

      if (!context) throw new Error("2d verification context is unavailable")

      context.drawImage(image, 0, 0)

      const pixels = context.getImageData(
        0,
        0,
        canvas.width,
        canvas.height,
      ).data
      let activePixels = 0
      let redPixels = 0
      let strongestRed = Number.NEGATIVE_INFINITY
      let strongestColor = [0, 0, 0, 0]

      for (let offset = 0; offset < pixels.length; offset += 4) {
        const red = pixels[offset]
        const green = pixels[offset + 1]
        const blue = pixels[offset + 2]
        const alpha = pixels[offset + 3]

        if (alpha > 8) activePixels++
        if (
          alpha > 32 &&
          red > 160 &&
          red > green * 1.35 &&
          red > blue * 1.35
        ) {
          redPixels++
        }

        const redStrength = red - Math.max(green, blue)

        if (alpha > 32 && redStrength > strongestRed) {
          strongestRed = redStrength
          strongestColor = [red, green, blue, alpha]
        }
      }

      return {
        size: [canvas.width, canvas.height],
        activePixels,
        redPixels,
        strongestRed,
        strongestColor,
      }
    }
    const capture = async (label) => {
      const { app, heatmap } = globalThis.__playground
      const screenDataUrl = await app.renderer.extract.base64({
        target: app.stage,
        frame: app.screen,
        resolution: 1,
        antialias: false,
      })
      const localDataUrl = await app.renderer.extract.base64({
        target: heatmap._colorize.mesh,
        resolution: 0.25,
        antialias: false,
      })
      let accumulation = null

      if (backendName === "webgl") {
        const gl = app.renderer.gl
        const renderTarget = app.renderer.renderTarget.getRenderTarget(
          heatmap._rt,
        )
        const gpuRenderTarget =
          app.renderer.renderTarget.getGpuRenderTarget(renderTarget)
        const pixels = new Float32Array(
          renderTarget.width * renderTarget.height * 4,
        )

        gl.bindFramebuffer(gl.FRAMEBUFFER, gpuRenderTarget.framebuffer)
        gl.readPixels(
          0,
          0,
          renderTarget.width,
          renderTarget.height,
          gl.RGBA,
          gl.FLOAT,
          pixels,
        )

        let maxDensity = 0
        let maxWeight = 0
        let activePixels = 0

        for (let offset = 0; offset < pixels.length; offset += 4) {
          const density = pixels[offset]
          const weight = pixels[offset + 1]

          if (density > maxDensity) maxDensity = density
          if (weight > maxWeight) maxWeight = weight
          if (density > 0) activePixels++
        }
        accumulation = {
          size: [renderTarget.width, renderTarget.height],
          error: gl.getError(),
          maxDensity,
          maxWeight,
          activePixels,
        }
      }

      const chunkInstances = heatmap._intensity._chunks.map(
        (chunk) => chunk.mesh.geometry.instanceCount,
      )
      const chunkWeights = heatmap._intensity._chunks.map((chunk) => {
        let positive = 0
        let total = 0

        for (
          let offset = 2;
          offset < chunk.mesh.geometry.instanceCount * 3;
          offset += 3
        ) {
          const weight = chunk.data[offset]

          if (weight > 0) positive++
          total += weight
        }

        return { positive, total }
      })

      return {
        label,
        zoom: heatmap.zoom,
        viewScale: heatmap.scale.x,
        radius: heatmap._intensity.radius,
        maxIntensity: heatmap.maxIntensity,
        format: heatmap._format,
        weightScale: heatmap._intensity.weightScale,
        storeCount: heatmap._store.count,
        sourceCount: heatmap._autoMaxSourceCount,
        currentResolution: heatmap.currentResolution,
        chunkInstances,
        chunkWeights,
        accumulation,
        screen: await analyze(screenDataUrl),
        local: await analyze(localDataUrl),
      }
    }

    globalThis.__playground.setPointCount(12_247)
    globalThis.__playground.reset()
    await settle()
    const fit = await capture("fit")

    globalThis.__playground.zoom(0.001)
    await settle()
    const minimum = await capture("minimum")

    return {
      backend: backendName,
      fit,
      minimum,
    }
  }, requestedBackend)

  console.log(JSON.stringify(report, null, 2))

  for (const sample of [report.fit, report.minimum]) {
    if (sample.screen.redPixels === 0 || sample.local.redPixels === 0) {
      throw new Error(`${sample.label} zoom lost the gradient red endpoint`)
    }
    if (sample.sourceCount !== 12_247) {
      throw new Error(
        `${sample.label} zoom changed the raw splat source: ${sample.sourceCount}`,
      )
    }
    if (
      sample.accumulation &&
      (sample.accumulation.maxDensity < sample.maxIntensity * 0.95 ||
        sample.accumulation.maxDensity > sample.maxIntensity * 1.1)
    ) {
      throw new Error(
        `${sample.label} normalization diverged from the accumulation peak`,
      )
    }
  }
  if (browserErrors.length > 0) {
    throw new Error(`browser errors: ${browserErrors.join(" | ")}`)
  }
  console.log("playground zoom extremes check: passed")
} finally {
  await browser.close()
}
