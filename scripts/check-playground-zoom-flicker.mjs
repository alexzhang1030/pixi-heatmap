import puppeteer from "puppeteer-core"

import { CHROME } from "./lib/browser.mjs"

const requestedPointCount = Number.parseInt(process.argv[2] ?? "12247", 10)
const wheelSteps = Number.parseInt(process.argv[3] ?? "12", 10)
const pulseBudget = Number.parseFloat(process.argv[4] ?? "0.04")

if (!Number.isSafeInteger(requestedPointCount) || requestedPointCount <= 0) {
  throw new Error(`invalid point count: ${process.argv[2]}`)
}
if (!Number.isSafeInteger(wheelSteps) || wheelSteps < 3) {
  throw new Error(`invalid wheel step count: ${process.argv[3]}`)
}
if (!Number.isFinite(pulseBudget) || pulseBudget <= 0) {
  throw new Error(`invalid pulse budget: ${process.argv[4]}`)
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
  await page.goto("http://127.0.0.1:3000/", {
    waitUntil: "networkidle2",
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
  await page.evaluate((count) => {
    globalThis.__playground.setPointCount(count)
    globalThis.__playground.reset()
  }, requestedPointCount)
  await page.waitForFunction(
    (count) => {
      const heatmap = globalThis.__playground?.heatmap

      return (
        heatmap?._store.count === count &&
        heatmap?._rtDirty === false &&
        heatmap?._fullSplatNeeded === false &&
        heatmap?._aggregationZoomPending === false &&
        heatmap?._fullAggregationPending === false &&
        heatmap?._autoMaxZoomPending === false &&
        heatmap?._autoMaxTransitionEndAt === 0
      )
    },
    { timeout: 60_000 },
    requestedPointCount,
  )

  const report = await page.evaluate(
    async ({ steps }) => {
      const playground = globalThis.__playground
      const { app, heatmap } = playground
      const canvas = app.canvas
      const gl = app.renderer.gl
      const rect = canvas.getBoundingClientRect()
      const centerX = rect.left + rect.width / 2
      const centerY = rect.top + rect.height / 2
      const pixels = new Uint8Array(canvas.width * canvas.height * 4)
      const samples = []
      const settleFrames = 12

      if (!gl) throw new Error("zoom flicker probe requires WebGL")

      await new Promise((resolve) => {
        const sampleFrame = () => {
          gl.readPixels(
            0,
            0,
            canvas.width,
            canvas.height,
            gl.RGBA,
            gl.UNSIGNED_BYTE,
            pixels,
          )

          let totalLuma = 0
          let activePixels = 0
          let peakLuma = 0

          for (let offset = 0; offset < pixels.length; offset += 16) {
            const alpha = pixels[offset + 3]

            if (alpha <= 4) continue

            const luma =
              pixels[offset] * 0.2126 +
              pixels[offset + 1] * 0.7152 +
              pixels[offset + 2] * 0.0722

            totalLuma += luma
            activePixels++
            peakLuma = Math.max(peakLuma, luma)
          }

          const index = samples.length

          samples.push({
            index,
            phase:
              index === 0
                ? "baseline"
                : index <= steps
                  ? "gesture"
                  : "settling",
            zoom: heatmap.zoom,
            viewScale: heatmap.scale.x,
            maxIntensity: heatmap.maxIntensity,
            resolution: heatmap.currentResolution,
            totalLuma,
            activePixels,
            peakLuma,
            fullSplatNeeded: heatmap._fullSplatNeeded,
            aggregationPending:
              heatmap._aggregationZoomPending ||
              heatmap._fullAggregationPending ||
              heatmap._appendsSinceSync,
            normalizationPending:
              heatmap._autoMaxZoomPending ||
              heatmap._autoMaxTransitionEndAt > 0,
          })

          if (index < steps) {
            canvas.dispatchEvent(
              new WheelEvent("wheel", {
                deltaY: -25,
                clientX: centerX,
                clientY: centerY,
                ctrlKey: true,
                bubbles: true,
                cancelable: true,
              }),
            )
          }
          if (index >= steps + settleFrames) {
            app.ticker.remove(sampleFrame)
            resolve()
          }
        }

        app.ticker.add(sampleFrame, undefined, -100)
      })

      return {
        backend: playground.backend,
        pointCount: heatmap._store.count,
        canvasSize: [canvas.width, canvas.height],
        samples,
      }
    },
    { steps: wheelSteps },
  )

  const gesture = report.samples.filter((sample) => sample.phase === "gesture")
  const transition = report.samples.slice(1)
  const pulses = []

  for (let index = 1; index < transition.length - 1; index++) {
    const previous = Math.log(Math.max(1, transition[index - 1].totalLuma))
    const current = Math.log(Math.max(1, transition[index].totalLuma))
    const next = Math.log(Math.max(1, transition[index + 1].totalLuma))

    pulses.push({
      index: transition[index].index,
      value: Math.abs(current - (previous + next) / 2),
    })
  }

  const peakPulse = pulses.reduce(
    (peak, pulse) => (pulse.value > peak.value ? pulse : peak),
    { index: -1, value: 0 },
  )
  const baselineActivePixels = report.samples[0].activePixels
  const minimumActiveRatio =
    Math.min(...gesture.map((sample) => sample.activePixels)) /
    Math.max(1, baselineActivePixels)

  console.log(
    JSON.stringify(
      {
        ...report,
        pulseBudget,
        peakPulse,
        minimumActiveRatio,
      },
      null,
      2,
    ),
  )

  if (peakPulse.value > pulseBudget) {
    throw new Error(`zoom luminance pulse exceeded budget: ${peakPulse.value}`)
  }
  if (minimumActiveRatio < 0.5) {
    throw new Error(`zoom active-pixel ratio collapsed: ${minimumActiveRatio}`)
  }
  if (browserErrors.length > 0) {
    throw new Error(`browser errors: ${browserErrors.join(" | ")}`)
  }

  console.log("playground zoom flicker check: passed")
} finally {
  await browser.close()
}
