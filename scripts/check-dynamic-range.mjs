import puppeteer from "puppeteer-core"

import { CHROME, collectBrowserErrors } from "./lib/browser.mjs"
import { assertDynamicRange } from "./lib/dynamic-range.mjs"

const requestedBackend = process.argv[2] ?? "webgl"

if (requestedBackend !== "webgl" && requestedBackend !== "webgpu") {
  throw new Error(`unsupported backend: ${requestedBackend}`)
}

const browser = await puppeteer.launch({
  executablePath: process.env.CHROME_EXECUTABLE_PATH ?? CHROME,
  headless: "new",
  args: ["--enable-unsafe-webgpu", "--window-size=1280,1000"],
})
const page = await browser.newPage()
const browserErrors = collectBrowserErrors(page)

await page.setViewport({ width: 1280, height: 1000 })

try {
  await page.goto(process.env.HEATMAP_DOCS_URL ?? "http://127.0.0.1:3000/", {
    waitUntil: "domcontentloaded",
    timeout: 60_000,
  })
  await page.waitForFunction(() => globalThis.__hm?.heatmap, {
    timeout: 60_000,
  })

  const report = await page.evaluate(async (backendName) => {
    const original = globalThis.__hm

    if (original.app.renderer.name !== backendName) {
      const previousApp = original.app
      const target = [...document.querySelectorAll("#interaction button")].find(
        (button) => button.textContent?.trim().toLowerCase() === backendName,
      )

      if (!(target instanceof HTMLButtonElement)) {
        throw new Error(`missing ${backendName} backend button`)
      }
      target.click()

      const deadline = performance.now() + 30_000

      while (
        (globalThis.__hm?.app?.renderer?.name !== backendName ||
          globalThis.__hm?.app === previousApp) &&
        performance.now() < deadline
      ) {
        await new Promise((resolve) => setTimeout(resolve, 25))
      }
    }

    const { app, HeatmapLayer } = globalThis.__hm
    if (app.renderer.name !== backendName) {
      throw new Error(`expected ${backendName}, got ${app.renderer.name}`)
    }
    const width = 640
    const height = 320
    const weakPoints = []

    for (let y = 40; y <= 280; y += 40) {
      for (let x = 280; x <= 600; x += 40) {
        weakPoints.push({ x, y })
      }
    }

    const points = new Float32Array((weakPoints.length + 1) * 3)

    points[0] = 120
    points[1] = 160
    points[2] = 16_384
    for (let index = 0; index < weakPoints.length; index++) {
      const point = weakPoints[index]
      const offset = (index + 1) * 3

      points[offset] = point.x
      points[offset + 1] = point.y
      points[offset + 2] = 1
    }

    app.ticker.stop()
    app.stage.removeChildren()

    const options = {
      width,
      height,
      radius: 14,
      minZoom: 1,
      maxZoom: 8,
      optimization: "auto",
      webgpuDensity: "raster",
      gradient: {
        0: "#2b83ba",
        0.4: "#abdda4",
        0.7: "#fdae61",
        1: "#d7191c",
      },
    }
    const offsetX = Math.floor((app.screen.width - width) / 2)
    const offsetY = Math.floor((app.screen.height - height) / 2)

    const capture = async (toneMapping) => {
      const heatmap = new HeatmapLayer({ ...options, toneMapping })
      try {
        heatmap.position.set(offsetX, offsetY)
        heatmap.setRaw(points)
        app.stage.addChild(heatmap)

        const nextFrame = () =>
          new Promise((resolve) => requestAnimationFrame(resolve))
        const deadline = performance.now() + 5_000
        let quietFrames = 0

        while (performance.now() < deadline && quietFrames < 3) {
          heatmap.update(app.renderer)
          await nextFrame()

          const busy =
            heatmap._fullSplatNeeded ||
            heatmap._autoMaxPending ||
            heatmap._autoMaxZoomPending ||
            heatmap._autoMaxTransitionEndAt > 0

          quietFrames = busy ? 0 : quietFrames + 1
        }

        if (quietFrames < 3) {
          throw new Error(`dynamic range did not settle in ${toneMapping} mode`)
        }

        const dataUrl = await app.renderer.extract.base64({
          target: app.stage,
          frame: app.screen,
          resolution: 1,
          antialias: false,
        })
        const image = new Image()

        await new Promise((resolve, reject) => {
          image.onload = resolve
          image.onerror = () => reject(new Error("extract image decode failed"))
          image.src = dataUrl
        })

        const canvas = document.createElement("canvas")
        const context = canvas.getContext("2d", { willReadFrequently: true })

        if (!context) throw new Error("2d verification context is unavailable")
        canvas.width = image.naturalWidth
        canvas.height = image.naturalHeight
        context.drawImage(image, 0, 0)
        const pixels = context.getImageData(
          0,
          0,
          canvas.width,
          canvas.height,
        ).data
        const sample = (localX, localY) => {
          let maxAlpha = 0
          let strongest = [0, 0, 0, 0]

          for (let deltaY = -2; deltaY <= 2; deltaY++) {
            for (let deltaX = -2; deltaX <= 2; deltaX++) {
              const x = Math.round(offsetX + localX + deltaX)
              const y = Math.round(offsetY + localY + deltaY)
              const offset = (y * canvas.width + x) * 4
              const alpha = pixels[offset + 3]

              if (alpha > maxAlpha) {
                maxAlpha = alpha
                strongest = Array.from(pixels.slice(offset, offset + 4))
              }
            }
          }

          return { maxAlpha, strongest }
        }
        const weakSamples = weakPoints.map((point) => sample(point.x, point.y))
        const visibleWeakPoints = weakSamples.filter(
          (entry) => entry.maxAlpha >= 8,
        ).length
        const hotspot = sample(120, 160)
        const background = sample(30, 30)
        const result = {
          pointCount: heatmap._store.count,
          maxIntensity: heatmap.maxIntensity,
          optimizationProfile: heatmap.optimizationProfile,
          weakPointCount: weakPoints.length,
          visibleWeakPoints,
          minimumWeakAlpha: Math.min(
            ...weakSamples.map((entry) => entry.maxAlpha),
          ),
          maximumWeakAlpha: Math.max(
            ...weakSamples.map((entry) => entry.maxAlpha),
          ),
          hotspot,
          background,
        }

        return result
      } finally {
        app.stage.removeChild(heatmap)
        heatmap.destroy()
      }
    }

    return {
      backend: app.renderer.name,
      linear: await capture("linear"),
      adaptive: await capture("adaptive"),
    }
  }, requestedBackend)

  console.log(JSON.stringify(report, null, 2))

  if (browserErrors.length > 0) {
    throw new Error(`browser errors: ${browserErrors.join(" | ")}`)
  }
  assertDynamicRange(report)

  console.log("dynamic range check: passed")
} finally {
  await browser.close()
}
