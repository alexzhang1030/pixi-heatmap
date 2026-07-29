import puppeteer from "puppeteer-core"

import { CHROME } from "./lib/browser.mjs"

const docsUrl = process.env.DOCS_URL ?? "http://127.0.0.1:3000/#examples"
const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: "new",
  args: ["--window-size=1280,1100"],
})
const page = await browser.newPage()
const browserErrors = []

await page.setViewport({ width: 1280, height: 1100 })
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
  await page.waitForFunction(
    () => globalThis.__rw?.heatmap?._store?.count > 0,
    { timeout: 60_000 },
  )
  await page.evaluate(() => {
    document
      .querySelector("#examples")
      ?.scrollIntoView({ block: "center", behavior: "instant" })
    const realworld = globalThis.__rw

    realworld.heatmap.update(realworld.app.renderer)
  })
  await page.waitForFunction(() => globalThis.__rw?.heatmap?._rt, {
    timeout: 60_000,
  })
  await page.evaluate(
    () =>
      new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(resolve)),
      ),
  )

  async function measureZoom(viewZoom, effectiveZoom) {
    await page.evaluate((zoom) => {
      const realworld = globalThis.__rw

      realworld.setDisplayZoom(zoom)
      realworld.heatmap.update(realworld.app.renderer)
    }, viewZoom)
    await page.waitForFunction(
      (view, effective) => {
        const realworld = globalThis.__rw
        const backdrop = document.querySelector("[data-realworld-backdrop]")
        const transform = backdrop ? getComputedStyle(backdrop).transform : ""
        const match = transform.match(/^matrix\(([^,]+)/)
        const backdropScale = match ? Number.parseFloat(match[1]) : 1

        return (
          Math.abs(realworld.scene.scale.x - view) <= 1e-6 &&
          Math.abs(realworld.heatmap.zoom - effective) <= 1e-6 &&
          Math.abs(backdropScale - view) <= 1e-6
        )
      },
      { timeout: 10_000 },
      viewZoom,
      effectiveZoom,
    )

    return page.evaluate(() => ({
      view: globalThis.__rw.scene.scale.x,
      effective: globalThis.__rw.heatmap.zoom,
    }))
  }

  const zooms = {
    belowMinimum: await measureZoom(0.35, 0.5),
    default: await measureZoom(1, 1),
    aboveMaximum: await measureZoom(3, 2),
  }

  await measureZoom(1, 1)
  await page.evaluate(async () => {
    const realworld = globalThis.__rw
    const deadline = performance.now() + 2_000
    let frames = 0

    do {
      realworld.heatmap.update(realworld.app.renderer)
      realworld.app.render()
      await new Promise((resolve) => requestAnimationFrame(resolve))
      frames++
    } while (
      (frames < 3 ||
        realworld.heatmap._aggregationZoomPending ||
        realworld.heatmap._fullAggregationPending ||
        realworld.heatmap._pendingResults.length > 0 ||
        realworld.heatmap._fullSplatNeeded) &&
      performance.now() < deadline
    )
  })
  const report = await page.evaluate(async () => {
    const realworld = globalThis.__rw
    const canvas = realworld.app.canvas
    const backdrop = document.querySelector("[data-realworld-backdrop]")
    const presets = [...document.querySelectorAll("[data-realworld-zoom]")].map(
      (button) => Number.parseFloat(button.dataset.value),
    )
    const dataUrl = await realworld.app.renderer.extract.base64(
      realworld.app.stage,
    )
    const image = new Image()

    await new Promise((resolve, reject) => {
      image.onload = resolve
      image.onerror = () => reject(new Error("extract image decode failed"))
      image.src = dataUrl
    })

    const sample = document.createElement("canvas")

    sample.width = image.naturalWidth
    sample.height = image.naturalHeight

    const context = sample.getContext("2d")

    if (!context) throw new Error("2d verification context is unavailable")

    context.drawImage(image, 0, 0)

    const pixels = context.getImageData(0, 0, sample.width, sample.height).data
    let activePixels = 0
    let maximumAlpha = 0

    for (let offset = 0; offset < pixels.length; offset += 4) {
      const alpha = pixels[offset + 3]

      if (alpha > 8) activePixels++
      maximumAlpha = Math.max(maximumAlpha, alpha)
    }

    return {
      zoomBounds: realworld.zoomBounds,
      presets,
      activePixels,
      maximumAlpha,
      canvasPosition: getComputedStyle(canvas).position,
      canvasZIndex: getComputedStyle(canvas).zIndex,
      hostOverflow: getComputedStyle(canvas.parentElement).overflow,
      backdropZIndex: backdrop ? getComputedStyle(backdrop).zIndex : null,
      minOpacity: realworld.heatmap._options.minOpacity,
      pointCount: realworld.heatmap._store.count,
    }
  })

  const result = { zooms, ...report, browserErrors }

  console.log(JSON.stringify(result, null, 2))

  const checks = [
    report.zoomBounds.min === 0.5,
    report.zoomBounds.max === 2,
    report.presets.join(",") === "0.35,1,3",
    report.canvasPosition === "absolute",
    report.hostOverflow === "hidden",
    Number.parseInt(report.canvasZIndex, 10) >
      Number.parseInt(report.backdropZIndex ?? "0", 10),
    report.minOpacity === 0.08,
    report.pointCount > 0,
    report.activePixels > 100,
    report.maximumAlpha > 32,
    browserErrors.length === 0,
  ]

  if (checks.some((passed) => !passed)) {
    throw new Error(
      `real-world example verification failed: ${JSON.stringify(result)}`,
    )
  }
} finally {
  await browser.close()
}
