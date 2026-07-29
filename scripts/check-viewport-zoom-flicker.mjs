import puppeteer from "puppeteer-core"

import { CHROME } from "./lib/browser.mjs"

const mode = process.argv[2] ?? "auto"
const compactOutput = process.argv[3] === "compact"
const pulseBudget = Number.parseFloat(process.argv[4] ?? "0.085")
const subsetCount = Number.parseInt(process.argv[5] ?? "16384", 10)
const docsUrl = process.env.DOCS_URL ?? "http://127.0.0.1:3000/#viewport"

if (!["auto", "direct", "fixed", "inline", "subset"].includes(mode)) {
  throw new Error(`invalid mode: ${mode}`)
}
if (!Number.isFinite(pulseBudget) || pulseBudget <= 0) {
  throw new Error(`invalid pulse budget: ${process.argv[4]}`)
}
if (!Number.isSafeInteger(subsetCount) || subsetCount <= 0) {
  throw new Error(`invalid subset count: ${process.argv[5]}`)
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
  if (mode === "inline") {
    const previousUid = await page.evaluate(() => globalThis.__hm.heatmap.uid)

    await page.click("#viewport input[type=checkbox]")
    await page.waitForFunction(
      (uid) => globalThis.__hm?.heatmap?.uid !== uid,
      { timeout: 60_000 },
      previousUid,
    )
  }
  await page.evaluate(() => {
    document
      .querySelector("#viewport")
      ?.scrollIntoView({ block: "start", behavior: "instant" })
  })
  await page.waitForFunction(
    () => {
      const heatmap = globalThis.__hm?.heatmap

      return (
        heatmap?._rtDirty === false &&
        heatmap?._fullSplatNeeded === false &&
        heatmap?._aggregationZoomPending === false &&
        heatmap?._fullAggregationPending === false &&
        heatmap?._autoMaxZoomPending === false &&
        heatmap?._autoMaxTransitionEndAt === 0
      )
    },
    { timeout: 60_000 },
  )
  if (mode === "fixed") {
    await page.evaluate(() => {
      const heatmap = globalThis.__hm.heatmap

      heatmap.setMaxIntensity(heatmap.maxIntensity)
    })
  }
  if (mode === "direct") {
    await page.evaluate(() => {
      const heatmap = globalThis.__hm.heatmap
      const count = heatmap._store.count
      const data = heatmap._store.data.slice(0, count * 3)

      heatmap._options.aggregation = false
      heatmap.setRaw(data, count)
      heatmap.setMaxIntensity("auto")
    })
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
  }
  if (mode === "subset") {
    await page.evaluate((count) => {
      const heatmap = globalThis.__hm.heatmap
      const data = heatmap._store.data.slice(0, count * 3)

      heatmap.setRaw(data, count)
    }, subsetCount)
    await page.waitForFunction(
      (count) => {
        const heatmap = globalThis.__hm?.heatmap

        return (
          heatmap?._store.count === count &&
          heatmap?._rtDirty === false &&
          heatmap?._fullSplatNeeded === false &&
          heatmap?._aggregationZoomPending === false &&
          heatmap?._fullAggregationPending === false
        )
      },
      { timeout: 60_000 },
      subsetCount,
    )
  }

  const report = await page.evaluate(async () => {
    const { app, heatmap, viewport } = globalThis.__hm
    const canvas = app.canvas
    const gl = app.renderer.gl
    const rect = canvas.getBoundingClientRect()
    const centerX = rect.left + rect.width / 2
    const centerY = rect.top + rect.height / 2
    const pixels = new Uint8Array(canvas.width * canvas.height * 4)
    const samples = []
    const zoomFrames = 14
    const settleFrames = 24
    const zoomOutStart = zoomFrames + settleFrames
    const zoomOutEnd = zoomOutStart + zoomFrames
    const totalFrames = zoomOutEnd + settleFrames
    let previousFrameAt = performance.now()

    if (!gl) throw new Error("viewport zoom flicker probe requires WebGL")

    for (const child of viewport.children) {
      if (child !== heatmap) child.visible = false
    }

    await new Promise((resolve) => {
      const sampleFrame = () => {
        const frameAt = performance.now()
        const frameMs = frameAt - previousFrameAt

        previousFrameAt = frameAt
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
        const phase =
          index === 0
            ? "baseline"
            : index <= zoomFrames
              ? "zoom-in"
              : index <= zoomOutStart
                ? "settling-in"
                : index <= zoomOutEnd
                  ? "zoom-out"
                  : "settling-out"

        samples.push({
          index,
          phase,
          viewportScale: viewport.scale.x,
          heatmapZoom: heatmap.zoom,
          maxIntensity: heatmap.maxIntensity,
          sourceCount: heatmap._autoMaxSourceCount,
          snapshotStrategy:
            heatmap._renderSnapshotIdentity?.effectiveStrategy ?? null,
          snapshotFinal: heatmap._renderSnapshotFinal,
          snapshotConfigKey: heatmap._renderSnapshotIdentity?.configKey ?? null,
          autoSourceMatchesSnapshot:
            heatmap._autoMaxSourceSnapshotKey === heatmap._autoMaxSnapshotKey,
          weightScale: heatmap._intensity.weightScale,
          resolution: heatmap.currentResolution,
          frameMs,
          totalLuma,
          activePixels,
          peakLuma,
          aggregationPending:
            heatmap._aggregationZoomPending ||
            heatmap._fullAggregationPending ||
            heatmap._appendsSinceSync,
          normalizationPending:
            heatmap._autoMaxZoomPending || heatmap._autoMaxTransitionEndAt > 0,
        })

        if (
          index < zoomFrames ||
          (index >= zoomOutStart && index < zoomOutEnd)
        ) {
          canvas.dispatchEvent(
            new WheelEvent("wheel", {
              deltaY: index < zoomFrames ? -25 : 25,
              clientX: centerX,
              clientY: centerY,
              ctrlKey: true,
              bubbles: true,
              cancelable: true,
            }),
          )
        }
        if (index >= totalFrames) {
          app.ticker.remove(sampleFrame)
          resolve()
        }
      }

      app.ticker.add(sampleFrame, undefined, -100)
    })

    return {
      pointCount: heatmap._store.count,
      canvasSize: [canvas.width, canvas.height],
      samples,
    }
  })

  const pulses = []

  for (let index = 2; index < report.samples.length - 1; index++) {
    const previous = report.samples[index - 1]
    const current = report.samples[index]
    const next = report.samples[index + 1]

    const previousLuma = Math.log(Math.max(1, previous.totalLuma))
    const currentLuma = Math.log(Math.max(1, current.totalLuma))
    const nextLuma = Math.log(Math.max(1, next.totalLuma))

    pulses.push({
      index: current.index,
      phase: current.phase,
      value: Math.abs(currentLuma - (previousLuma + nextLuma) / 2),
    })
  }

  const peakPulse = pulses.reduce(
    (peak, pulse) => (pulse.value > peak.value ? pulse : peak),
    { index: -1, phase: "none", value: 0 },
  )

  const output = {
    mode,
    pointCount: report.pointCount,
    canvasSize: report.canvasSize,
    pulseBudget,
    peakPulse,
    minimumActivePixels: Math.min(
      ...report.samples.map((sample) => sample.activePixels),
    ),
    p95FrameMs: report.samples
      .slice(1)
      .map((sample) => sample.frameMs)
      .sort((a, b) => a - b)[Math.floor((report.samples.length - 2) * 0.95)],
    samples: compactOutput
      ? report.samples.filter(
          (sample) =>
            sample.index <= 1 ||
            Math.abs(sample.index - peakPulse.index) <= 2 ||
            [
              13, 14, 15, 16, 37, 38, 39, 40, 50, 51, 52, 53, 54, 74, 75, 76,
            ].includes(sample.index),
        )
      : report.samples,
  }

  console.log(JSON.stringify(output, null, 2))

  if (peakPulse.value > pulseBudget) {
    throw new Error(
      `viewport zoom luminance pulse exceeded budget: ${peakPulse.value}`,
    )
  }
  if (browserErrors.length > 0) {
    throw new Error(`browser errors: ${browserErrors.join(" | ")}`)
  }

  console.log("viewport zoom flicker check: passed")
} finally {
  await browser.close()
}
