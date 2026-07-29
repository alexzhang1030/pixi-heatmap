import puppeteer from "puppeteer-core"

import { CHROME } from "./lib/browser.mjs"

const mode = process.argv[2] ?? "auto"
const compactOutput = process.argv[3] === "compact"
const pulseBudget = Number.parseFloat(process.argv[4] ?? "0.085")
const subsetCount = Number.parseInt(process.argv[5] ?? "16384", 10)
const cycles = Number.parseInt(process.argv[6] ?? "6", 10)
const repeatBudget = Number.parseFloat(process.argv[7] ?? "0.02")
const route = process.argv[8] ?? "roundtrip"
const zoomFrames = Number.parseInt(process.argv[9] ?? "14", 10)
const settleFrames = Number.parseInt(process.argv[10] ?? "24", 10)
const wheelDelta = Number.parseFloat(process.argv[11] ?? "25")
const docsUrl = process.env.DOCS_URL ?? "http://127.0.0.1:3000/#interaction"

if (!["auto", "direct", "fixed", "subset"].includes(mode)) {
  throw new Error(`invalid mode: ${mode}`)
}
if (!Number.isFinite(pulseBudget) || pulseBudget <= 0) {
  throw new Error(`invalid pulse budget: ${process.argv[4]}`)
}
if (!Number.isSafeInteger(subsetCount) || subsetCount <= 0) {
  throw new Error(`invalid subset count: ${process.argv[5]}`)
}
if (!Number.isSafeInteger(cycles) || cycles <= 0) {
  throw new Error(`invalid cycle count: ${process.argv[6]}`)
}
if (!Number.isFinite(repeatBudget) || repeatBudget <= 0) {
  throw new Error(`invalid repeat budget: ${process.argv[7]}`)
}
if (!["roundtrip", "zoom-in"].includes(route)) {
  throw new Error(`invalid route: ${route}`)
}
if (!Number.isSafeInteger(zoomFrames) || zoomFrames <= 0) {
  throw new Error(`invalid zoom frame count: ${process.argv[9]}`)
}
if (!Number.isSafeInteger(settleFrames) || settleFrames <= 0) {
  throw new Error(`invalid settle frame count: ${process.argv[10]}`)
}
if (!Number.isFinite(wheelDelta) || wheelDelta <= 0) {
  throw new Error(`invalid wheel delta: ${process.argv[11]}`)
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

  const report = await page.evaluate(
    async (
      cycleCount,
      gestureRoute,
      requestedZoomFrames,
      requestedSettleFrames,
      requestedWheelDelta,
    ) => {
      const { app, heatmap, viewport } = globalThis.__hm
      const canvas = app.canvas
      const gl = app.renderer.gl
      const rect = canvas.getBoundingClientRect()
      const centerX = rect.left + rect.width / 2
      const centerY = rect.top + rect.height / 2
      const pixels = new Uint8Array(canvas.width * canvas.height * 4)
      const samples = []
      const zoomFrames = requestedZoomFrames
      const settleFrames = requestedSettleFrames
      const gestureFrames =
        gestureRoute === "zoom-in" ? zoomFrames : zoomFrames * 2 * cycleCount
      const totalFrames = gestureFrames + settleFrames
      const referenceFrames = new Array(zoomFrames * 2)
      let previousSampledLuma = null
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

          const index = samples.length
          const gestureIndex = Math.max(0, index - 1)
          const cycleFrame = gestureIndex % (zoomFrames * 2)
          const cycle = Math.floor(gestureIndex / (zoomFrames * 2)) + 1
          const sampledLuma = new Uint8Array(Math.ceil(pixels.length / 16))
          let totalLuma = 0
          let activePixels = 0
          let peakLuma = 0
          let sampleIndex = 0

          for (let offset = 0; offset < pixels.length; offset += 16) {
            const alpha = pixels[offset + 3]

            if (alpha <= 4) {
              sampleIndex++

              continue
            }

            const luma =
              pixels[offset] * 0.2126 +
              pixels[offset + 1] * 0.7152 +
              pixels[offset + 2] * 0.0722

            sampledLuma[sampleIndex++] = Math.round(luma)
            totalLuma += luma
            activePixels++
            peakLuma = Math.max(peakLuma, luma)
          }

          let repeatResidual = 0
          let frameResidual = 0

          if (previousSampledLuma) {
            let difference = 0
            let magnitude = 0

            for (let pixel = 0; pixel < sampledLuma.length; pixel++) {
              const expected = previousSampledLuma[pixel]
              const actual = sampledLuma[pixel]

              difference += Math.abs(expected - actual)
              magnitude += Math.max(expected, actual)
            }

            frameResidual = difference / Math.max(1, magnitude)
          }
          previousSampledLuma = sampledLuma

          if (gestureRoute === "roundtrip" && index > 0 && cycle === 1) {
            referenceFrames[cycleFrame] = sampledLuma
          } else if (
            gestureRoute === "roundtrip" &&
            index > 0 &&
            cycle <= cycleCount
          ) {
            const reference = referenceFrames[cycleFrame]
            let difference = 0
            let magnitude = 0

            for (let pixel = 0; pixel < sampledLuma.length; pixel++) {
              const expected = reference[pixel]
              const actual = sampledLuma[pixel]

              difference += Math.abs(expected - actual)
              magnitude += Math.max(expected, actual)
            }

            repeatResidual = difference / Math.max(1, magnitude)
          }

          const phase =
            index === 0
              ? "baseline"
              : index <= gestureFrames
                ? gestureRoute === "zoom-in"
                  ? "zoom-in"
                  : `cycle-${cycle}-${
                      cycleFrame < zoomFrames ? "zoom-in" : "zoom-out"
                    }`
                : "settling"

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
            snapshotConfigKey:
              heatmap._renderSnapshotIdentity?.configKey ?? null,
            autoSourceMatchesSnapshot:
              heatmap._autoMaxSourceSnapshotKey === heatmap._autoMaxSnapshotKey,
            weightScale: heatmap._intensity.weightScale,
            resolution: heatmap.currentResolution,
            frameMs,
            totalLuma,
            activePixels,
            peakLuma,
            repeatResidual,
            frameResidual,
            aggregationPending:
              heatmap._aggregationZoomPending ||
              heatmap._fullAggregationPending ||
              heatmap._appendsSinceSync,
            normalizationPending:
              heatmap._autoMaxZoomPending ||
              heatmap._autoMaxTransitionEndAt > 0,
          })

          if (index < gestureFrames) {
            const directionFrame = index % (zoomFrames * 2)

            canvas.dispatchEvent(
              new WheelEvent("wheel", {
                deltaY:
                  gestureRoute === "zoom-in" || directionFrame < zoomFrames
                    ? -requestedWheelDelta
                    : requestedWheelDelta,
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
        optimizationProfile: heatmap.optimizationProfile,
        zoomBounds: globalThis.__hm.zoomBounds,
        canvasSize: [canvas.width, canvas.height],
        gestureFrames,
        samples,
      }
    },
    cycles,
    route,
    zoomFrames,
    settleFrames,
    wheelDelta,
  )

  const pulses = []

  for (let index = 2; index < report.samples.length - 1; index++) {
    const previous = report.samples[index - 1]
    const current = report.samples[index]
    const next = report.samples[index + 1]

    if (previous.phase !== current.phase || next.phase !== current.phase) {
      continue
    }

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
  const peakRepeatResidual = report.samples.reduce(
    (peak, sample) =>
      sample.repeatResidual > peak.value
        ? {
            index: sample.index,
            phase: sample.phase,
            value: sample.repeatResidual,
          }
        : peak,
    { index: -1, phase: "none", value: 0 },
  )
  const peakSettlingResidual = report.samples.reduce(
    (peak, sample) =>
      sample.phase === "settling" && sample.frameResidual > peak.value
        ? { index: sample.index, value: sample.frameResidual }
        : peak,
    { index: -1, value: 0 },
  )
  const baseline = report.samples[0]
  const gestureEnd = report.samples[report.gestureFrames]
  const settled = report.samples.at(-1)
  const settledLumaResidual =
    route === "roundtrip"
      ? Math.abs(
          Math.log(Math.max(1, settled.totalLuma)) -
            Math.log(Math.max(1, baseline.totalLuma)),
        )
      : 0
  const settledScaleResidual = Math.abs(
    settled.viewportScale - gestureEnd.viewportScale,
  )
  const zoomBoundResidual =
    route === "zoom-in"
      ? Math.max(
          Math.abs(settled.viewportScale - report.zoomBounds.max),
          Math.abs(settled.heatmapZoom - report.zoomBounds.max),
        ) / report.zoomBounds.max
      : 0
  const minimumActiveRatio =
    Math.min(...report.samples.map((sample) => sample.activePixels)) /
    Math.max(1, baseline.activePixels)
  const resolutionScales = [
    ...new Set(report.samples.map((sample) => sample.resolution)),
  ]

  const output = {
    mode,
    cycles,
    route,
    zoomFrames,
    settleFrames,
    wheelDelta,
    pointCount: report.pointCount,
    optimizationProfile: report.optimizationProfile,
    canvasSize: report.canvasSize,
    pulseBudget,
    peakPulse,
    repeatBudget,
    peakRepeatResidual,
    peakSettlingResidual,
    settledLumaResidual,
    settledScaleResidual,
    zoomBoundResidual,
    settledSnapshotFinal: settled.snapshotFinal,
    settledAggregationPending: settled.aggregationPending,
    settledNormalizationPending: settled.normalizationPending,
    minimumActiveRatio,
    resolutionScales,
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
            Math.abs(sample.index - peakRepeatResidual.index) <= 2 ||
            Math.abs(sample.index - peakSettlingResidual.index) <= 2 ||
            sample.index >= report.samples.length - 3,
        )
      : report.samples,
  }

  console.log(JSON.stringify(output, null, 2))

  if (peakPulse.value > pulseBudget) {
    throw new Error(
      `viewport zoom luminance pulse exceeded budget: ${peakPulse.value}`,
    )
  }
  if (peakRepeatResidual.value > repeatBudget) {
    throw new Error(
      `viewport repeated-scale residual exceeded budget: ${peakRepeatResidual.value}`,
    )
  }
  if (peakSettlingResidual.value > repeatBudget) {
    throw new Error(
      `viewport settling residual exceeded budget: ${peakSettlingResidual.value}`,
    )
  }
  if (settledLumaResidual > 0.02 || settledScaleResidual > 1e-6) {
    throw new Error(
      `viewport zoom failed to return to baseline: luma=${settledLumaResidual}, scale=${settledScaleResidual}`,
    )
  }
  if (zoomBoundResidual > 1e-6) {
    throw new Error(
      `viewport zoom-in route missed the configured maximum: residual=${zoomBoundResidual}`,
    )
  }
  if (
    !settled.snapshotFinal ||
    settled.aggregationPending ||
    settled.normalizationPending
  ) {
    throw new Error("viewport zoom did not settle its final snapshot")
  }
  if (minimumActiveRatio < 0.75) {
    throw new Error(
      `viewport zoom active-pixel ratio dropped below budget: ${minimumActiveRatio}`,
    )
  }
  if (resolutionScales.length !== 1) {
    throw new Error(
      `viewport zoom changed accumulation resolution: ${resolutionScales.join(", ")}`,
    )
  }
  if (
    mode === "auto" &&
    (report.optimizationProfile.mode !== "auto" ||
      report.optimizationProfile.strategy !== "wide-range-quality" ||
      report.optimizationProfile.aggregation !== false ||
      report.optimizationProfile.resolution !== 1)
  ) {
    throw new Error(
      `viewport auto optimization selected ${JSON.stringify(report.optimizationProfile)}`,
    )
  }
  if (browserErrors.length > 0) {
    throw new Error(`browser errors: ${browserErrors.join(" | ")}`)
  }

  console.log("viewport zoom flicker check: passed")
} finally {
  await browser.close()
}
