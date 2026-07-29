import puppeteer from "puppeteer-core"

import { CHROME } from "./lib/browser.mjs"

const docsUrl = process.env.DOCS_URL ?? "http://127.0.0.1:3000/#interaction"
const screenshotPath = process.env.SCREENSHOT_PATH
const backend = process.argv[4] ?? process.env.BACKEND ?? "webgl"
const maxRedShare = Number.parseFloat(process.argv[2] ?? "0.03")
const minRedPixels = Number.parseInt(process.argv[3] ?? "8", 10)

if (!["webgl", "webgpu"].includes(backend)) {
  throw new Error(`invalid backend: ${backend}`)
}
if (!Number.isFinite(maxRedShare) || maxRedShare <= 0 || maxRedShare >= 1) {
  throw new Error(`invalid maximum red share: ${process.argv[2]}`)
}
if (!Number.isSafeInteger(minRedPixels) || minRedPixels <= 0) {
  throw new Error(`invalid minimum red pixels: ${process.argv[3]}`)
}

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: "new",
  args: ["--window-size=1280,1000"],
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
  await page.goto(docsUrl, {
    waitUntil: "networkidle2",
    timeout: 60_000,
  })
  await page.waitForFunction(() => globalThis.__hm?.heatmap, {
    timeout: 60_000,
  })
  await page.evaluate(() => {
    document
      .querySelector("#interaction")
      ?.scrollIntoView({ block: "start", behavior: "instant" })
  })
  if (backend === "webgpu") {
    await page.evaluate(() => {
      const button = [...document.querySelectorAll("#interaction button")].find(
        (candidate) => candidate.textContent?.trim().toLowerCase() === "webgpu",
      )

      button?.click()
    })
    await page.waitForFunction(
      () => globalThis.__hm?.app?.renderer?.name === "webgpu",
      { timeout: 60_000 },
    )
  }
  await page.waitForFunction(
    () => {
      const heatmap = globalThis.__hm?.heatmap

      return (
        heatmap?._rtDirty === false &&
        heatmap?._fullSplatNeeded === false &&
        heatmap?._autoMaxZoomPending === false &&
        heatmap?._autoMaxTransitionEndAt === 0
      )
    },
    { timeout: 60_000 },
  )

  const report = await page.evaluate(async () => {
    const { app, heatmap, viewport } = globalThis.__hm
    const fitScale = viewport.scale.x
    const visibility = viewport.children.map((child) => [child, child.visible])

    for (const child of viewport.children) {
      if (child !== heatmap) child.visible = false
    }

    const nextFrames = async (count = 3) => {
      for (let frame = 0; frame < count; frame++) {
        await new Promise((resolve) => requestAnimationFrame(resolve))
      }
    }

    const sample = async (label) => {
      const dataUrl = await app.renderer.extract.base64(app.stage)
      const image = new Image()

      image.src = dataUrl
      await new Promise((resolve, reject) => {
        image.onload = resolve
        image.onerror = reject
      })

      const readback = document.createElement("canvas")
      const context = readback.getContext("2d", { willReadFrequently: true })

      readback.width = image.naturalWidth
      readback.height = image.naturalHeight
      context.drawImage(image, 0, 0)

      const pixels = context.getImageData(
        0,
        0,
        readback.width,
        readback.height,
      ).data
      let visiblePixels = 0
      let redPixels = 0
      let warmPixels = 0
      const colorBuckets = new Set()

      for (let offset = 0; offset < pixels.length; offset += 4) {
        const r = pixels[offset]
        const g = pixels[offset + 1]
        const b = pixels[offset + 2]
        const alpha = pixels[offset + 3]

        if (alpha <= 16) continue

        visiblePixels++
        colorBuckets.add(`${r >> 4}:${g >> 4}:${b >> 4}:${alpha >> 4}`)

        if (r >= 180 && r >= g * 2 && r >= b * 2 && g <= 100) redPixels++
        if (r >= 180 && g <= 180 && b <= 96) warmPixels++
      }

      return {
        label,
        viewportScale: viewport.scale.x,
        heatmapZoom: heatmap.zoom,
        maxIntensity: heatmap.maxIntensity,
        weightScale: heatmap._intensity.weightScale,
        visiblePixels,
        redPixels,
        redShare: redPixels / Math.max(1, visiblePixels),
        warmShare: warmPixels / Math.max(1, visiblePixels),
        colorBucketCount: colorBuckets.size,
      }
    }

    await nextFrames()
    const fit = await sample("fit")

    viewport.setZoom(fitScale * 0.6, true)
    viewport.moveCenter(0, 0)
    await nextFrames(8)
    const minimum = await sample("minimum")

    for (const [child, visible] of visibility) child.visible = visible
    await nextFrames(4)

    return {
      backend: app.renderer.name,
      format: heatmap._format,
      optimizationProfile: heatmap.optimizationProfile,
      float32Blendable:
        app.renderer.gpu?.device?.features?.has("float32-blendable") ?? null,
      pointCount: heatmap._store.count,
      fit,
      minimum,
    }
  })

  console.log(JSON.stringify(report, null, 2))

  if (screenshotPath) {
    const canvas = await page.$("#interaction canvas")

    if (!canvas) throw new Error("viewport canvas is missing")
    await canvas.screenshot({ path: screenshotPath })
  }
  if (browserErrors.length > 0) {
    throw new Error(`browser errors: ${browserErrors.join(" | ")}`)
  }
  if (report.format !== "rgba32float") {
    throw new Error(`viewport high precision fell back to ${report.format}`)
  }
  if (
    report.optimizationProfile.mode !== "auto" ||
    report.optimizationProfile.strategy !== "wide-range-quality" ||
    report.optimizationProfile.aggregation !== false ||
    report.optimizationProfile.resolution !== 1
  ) {
    throw new Error(
      `viewport auto optimization selected ${JSON.stringify(report.optimizationProfile)}`,
    )
  }
  if (report.minimum.redPixels < minRedPixels) {
    throw new Error(
      `viewport minimum zoom lost the red endpoint: ${report.minimum.redPixels} pixels`,
    )
  }
  if (report.minimum.redShare > maxRedShare) {
    throw new Error(
      `viewport minimum zoom red share exceeded budget: ${report.minimum.redShare}`,
    )
  }
  if (
    Math.abs(report.minimum.redShare - report.fit.redShare) > 0.005 ||
    report.minimum.colorBucketCount < 20
  ) {
    throw new Error(
      "viewport minimum zoom lost color depth or changed its hot-end ratio",
    )
  }
} finally {
  await browser.close()
}
