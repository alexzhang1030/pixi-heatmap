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

  const report = await page.evaluate(
    async (backendName) => {
      const original = globalThis.__playground

      if (original.backend !== backendName) {
        const previousUid = original.heatmap.uid
        const target = [
          ...document.querySelectorAll("#playground button"),
        ].find(
          (button) => button.textContent?.trim().toLowerCase() === backendName,
        )

        if (!(target instanceof HTMLButtonElement)) {
          throw new Error(`missing ${backendName} backend button`)
        }
        target.click()

        const deadline = performance.now() + 30_000

        while (
          (globalThis.__playground?.backend !== backendName ||
            globalThis.__playground?.heatmap?.uid === previousUid) &&
          performance.now() < deadline
        ) {
          await new Promise((resolve) => setTimeout(resolve, 25))
        }
      }

      const { app, heatmap: template } = globalThis.__playground
      const HeatmapLayer = template.constructor
      const width = app.screen.width
      const height = app.screen.height
      const pointValues = []

      // Every pair shares a radius/4 cell immediately below zoom 1 and splits
      // at zoom 1. The left point sits deep in that cell, making a centroid
      // replacement visible while the raw reference changes only infinitesimally.
      for (let cellX = 4; cellX * 9 < width - 18; cellX += 4) {
        for (let cellY = 3; (cellY + 0.4) * 9 < height - 18; cellY += 4) {
          const boundaryX = cellX * 9
          const y = (cellY + 0.4) * 9

          for (let repeat = 0; repeat < 16; repeat++) {
            pointValues.push(boundaryX - 7.2, y, 1, boundaryX, y, 1)
          }
        }
      }
      const points = new Float32Array(pointValues)
      const pointCount = points.length / 3

      app.ticker.stop()
      app.stage.removeChildren()

      const sharedOptions = {
        width,
        height,
        radius: 36,
        maxIntensity: 96,
        resolution: 1,
        worker: true,
        decay: 0,
      }
      const aggregated = new HeatmapLayer({
        ...sharedOptions,
        aggregation: true,
      })
      const raw = new HeatmapLayer({
        ...sharedOptions,
        aggregation: false,
      })

      aggregated.setRaw(points, pointCount)
      raw.setRaw(points, pointCount)
      app.stage.addChild(aggregated, raw)

      const frame = app.screen.clone()
      const extractionResolution = 0.25
      const sampleWidth = Math.ceil(frame.width * extractionResolution)
      const sampleHeight = Math.ceil(frame.height * extractionResolution)
      const decodeCanvas = document.createElement("canvas")

      decodeCanvas.width = sampleWidth
      decodeCanvas.height = sampleHeight
      const context = decodeCanvas.getContext("2d", {
        willReadFrequently: true,
      })

      if (!context) throw new Error("2d verification context is unavailable")

      const nextFrame = () =>
        new Promise((resolve) => requestAnimationFrame(resolve))
      const positionLayer = (layer) => {
        layer.position.set(
          (frame.width - width) / 2,
          (frame.height - height) / 2,
        )
      }
      const settle = async (layer) => {
        const deadline = performance.now() + 2_000
        let frameIndex = 0

        do {
          layer.update(app.renderer)
          await nextFrame()
          frameIndex++
        } while (
          (frameIndex < 3 ||
            layer._aggregationZoomPending ||
            layer._fullAggregationPending ||
            layer._appendsSinceSync ||
            layer._pendingResults.length > 0 ||
            layer._fullSplatNeeded) &&
          performance.now() < deadline
        )
      }
      const capture = async (target) => {
        aggregated.renderable = target === aggregated
        raw.renderable = target === raw
        const dataUrl = await app.renderer.extract.base64({
          target: app.stage,
          frame,
          resolution: extractionResolution,
          antialias: false,
        })
        const image = new Image()

        await new Promise((resolve, reject) => {
          image.onload = resolve
          image.onerror = () => reject(new Error("extract image decode failed"))
          image.src = dataUrl
        })
        context.clearRect(0, 0, sampleWidth, sampleHeight)
        context.drawImage(image, 0, 0, sampleWidth, sampleHeight)

        return new Uint8ClampedArray(
          context.getImageData(0, 0, sampleWidth, sampleHeight).data,
        )
      }
      const luminance = (pixels, offset) =>
        pixels[offset] * 0.2126 +
        pixels[offset + 1] * 0.7152 +
        pixels[offset + 2] * 0.0722
      const samples = []
      let previousAggregated = null
      let previousRaw = null
      const zooms = [
        0.998,
        0.999,
        0.9998,
        0.99995,
        0.99999,
        1,
        1.00001,
        1.00005,
        1.0002,
        1.001,
        1.002,
        ...Array.from({ length: 36 }, (_, index) => 1.03 + index * 0.01),
      ]

      positionLayer(aggregated)
      positionLayer(raw)

      for (let index = 0; index < zooms.length; index++) {
        const zoom = zooms[index]

        aggregated.setZoom(zoom)
        raw.setZoom(zoom)
        await settle(aggregated)
        await settle(raw)

        const aggregatedPixels = await capture(aggregated)
        const rawPixels = await capture(raw)
        let referenceError = 0
        let transitionResidual = 0
        let changedPixels = 0
        let activePixels = 0

        for (let offset = 0; offset < aggregatedPixels.length; offset += 4) {
          const aggregatedValue = luminance(aggregatedPixels, offset)
          const rawValue = luminance(rawPixels, offset)
          const alpha = Math.max(
            aggregatedPixels[offset + 3],
            rawPixels[offset + 3],
          )

          if (alpha > 4) activePixels++
          referenceError += Math.abs(aggregatedValue - rawValue)

          if (previousAggregated && previousRaw) {
            const previousAggregatedValue = luminance(
              previousAggregated,
              offset,
            )
            const previousRawValue = luminance(previousRaw, offset)
            const residual = Math.abs(
              aggregatedValue -
                previousAggregatedValue -
                (rawValue - previousRawValue),
            )

            transitionResidual += residual
            if (residual > 8) changedPixels++
          }
        }

        const totalPixels = aggregatedPixels.length / 4

        samples.push({
          index,
          zoom,
          sourceCount: aggregated._intensity._chunks.reduce(
            (sum, chunk) => sum + chunk.mesh.geometry.instanceCount,
            0,
          ),
          cellSize: Number(aggregated.aggregationCellSize.toFixed(4)),
          referenceError: Number(
            (referenceError / Math.max(1, activePixels)).toFixed(4),
          ),
          transitionResidual: Number(
            (transitionResidual / Math.max(1, activePixels)).toFixed(4),
          ),
          changedPixelRatio: Number(
            (changedPixels / Math.max(1, activePixels)).toFixed(6),
          ),
          activePixelRatio: Number((activePixels / totalPixels).toFixed(6)),
        })
        previousAggregated = aggregatedPixels
        previousRaw = rawPixels
      }

      aggregated.destroy()
      raw.destroy()

      const transitionSamples = samples.slice(1)
      const sortedResiduals = transitionSamples
        .map((sample) => sample.transitionResidual)
        .sort((a, b) => a - b)
      const peak = transitionSamples.reduce(
        (best, sample) =>
          sample.transitionResidual > best.transitionResidual ? sample : best,
        transitionSamples[0],
      )
      const fineTransitionSamples = transitionSamples.filter(
        (sample, index) =>
          sample.zoom - samples[index].zoom <= 0.00005 + Number.EPSILON,
      )
      const finePeak = fineTransitionSamples.reduce(
        (best, sample) =>
          sample.transitionResidual > best.transitionResidual ? sample : best,
        fineTransitionSamples[0],
      )
      return {
        backend: backendName,
        pointCount,
        sampleSize: [sampleWidth, sampleHeight],
        peak,
        finePeak,
        p95TransitionResidual:
          sortedResiduals[Math.floor(sortedResiduals.length * 0.95)],
        meanTransitionResidual:
          transitionSamples.reduce(
            (sum, sample) => sum + sample.transitionResidual,
            0,
          ) / transitionSamples.length,
        samples,
      }
    },
    requestedBackend,
  )

  console.log(JSON.stringify(report, null, 2))

  if (report.peak.transitionResidual > 0.01) {
    throw new Error(
      `zoom visual stability exceeded residual budget: ${report.peak.transitionResidual}`,
    )
  }
  const peakReferenceError = Math.max(
    ...report.samples.map((sample) => sample.referenceError),
  )

  if (peakReferenceError > 0.01) {
    throw new Error(
      `radius-following source diverged from raw rendering: ${peakReferenceError}`,
    )
  }
  if (
    report.samples.some((sample) => sample.sourceCount !== report.pointCount)
  ) {
    throw new Error("small radius-following dataset changed splat source")
  }
  if (browserErrors.length > 0) {
    throw new Error(`browser errors: ${browserErrors.join(" | ")}`)
  }
  console.log("zoom visual stability check: passed")
} finally {
  await browser.close()
}
