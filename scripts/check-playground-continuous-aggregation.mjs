import puppeteer from "puppeteer-core"

import { CHROME } from "./lib/browser.mjs"

const wheelSteps = Number.parseInt(process.argv[2] ?? "12", 10)
const compactOutput = process.argv[3] === "compact"
const requestedPointCount = Number.parseInt(process.argv[4] ?? "12247", 10)

if (!Number.isSafeInteger(wheelSteps) || wheelSteps <= 0) {
  throw new Error(`invalid wheel step count: ${process.argv[2]}`)
}
if (!Number.isSafeInteger(requestedPointCount) || requestedPointCount <= 0) {
  throw new Error(`invalid point count: ${process.argv[4]}`)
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

  const previousHeatmapUid = await page.evaluate(
    () => globalThis.__playground.heatmap.uid,
  )

  await page.evaluate(() => {
    const labels = document.querySelectorAll("#playground label")

    for (const label of labels) {
      const text = label.textContent?.trim().toLowerCase()
      const input = label.querySelector('input[type="checkbox"]')

      if (
        input instanceof HTMLInputElement &&
        input.checked &&
        text === "adaptive resolution"
      ) {
        input.click()
      }
    }
  })
  await page.waitForFunction(
    (uid) => {
      const playground = globalThis.__playground

      return Boolean(playground?.heatmap && playground.heatmap.uid !== uid)
    },
    { timeout: 60_000 },
    previousHeatmapUid,
  )
  await page.evaluate((count) => {
    globalThis.__playground.setPointCount(count)
  }, requestedPointCount)
  await page.waitForFunction(
    (count) => {
      const heatmap = globalThis.__playground?.heatmap

      return (
        heatmap?._store.count === count &&
        heatmap?._aggTailStart > 0 &&
        heatmap?._autoMaxSourceCount > 0 &&
        heatmap?._aggregationZoomPending === false
      )
    },
    { timeout: 60_000 },
    requestedPointCount,
  )

  const report = await page.evaluate(async (steps) => {
    const heatmap = globalThis.__playground.heatmap
    const canvas = globalThis.__playground.app.canvas
    const rect = canvas.getBoundingClientRect()
    const centerX = rect.left + rect.width / 2
    const centerY = rect.top + rect.height / 2
    const nextFrame = () =>
      new Promise((resolve) => requestAnimationFrame(resolve))
    const read = (phase, index) => {
      const sourceCount = heatmap._autoMaxSourceCount
      const words = new Uint32Array(
        heatmap._autoMaxSource.buffer,
        heatmap._autoMaxSource.byteOffset,
        sourceCount * 3,
      )
      let sourceHash = 2166136261

      for (const word of words) {
        sourceHash = Math.imul(sourceHash ^ word, 16777619) >>> 0
      }

      return {
        phase,
        index,
        zoom: heatmap.zoom,
        cellSize: heatmap.aggregationCellSize,
        maxIntensity: heatmap.maxIntensity,
        sourceCount,
        sourceHash,
        pending: heatmap._aggregationZoomPending,
        busy:
          heatmap._aggregationZoomPending ||
          heatmap._fullAggregationPending ||
          heatmap._appendsSinceSync,
        normalizing:
          heatmap._autoMaxZoomPending || heatmap._autoMaxTransitionEndAt > 0,
      }
    }
    const samples = [read("baseline", 0)]

    for (let index = 1; index <= steps; index++) {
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
      await new Promise((resolve) => setTimeout(resolve, 16))
      samples.push(read("gesture", index))
    }

    const finalWheelAt = performance.now()

    await new Promise((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(resolve)),
    )
    samples.push(read("final-frame", steps + 1))
    const finalGestureSource = samples.at(-1)
    const finalFrameLatencyMs = performance.now() - finalWheelAt
    const settleDeadline = performance.now() + 2_000
    let settleIndex = steps + 2

    while (
      (heatmap._aggregationZoomPending ||
        heatmap._fullAggregationPending ||
        heatmap._appendsSinceSync ||
        heatmap._autoMaxZoomPending ||
        heatmap._autoMaxTransitionEndAt > 0) &&
      performance.now() < settleDeadline
    ) {
      await nextFrame()
      samples.push(read("settling", settleIndex++))
    }
    samples.push(read("settled", settleIndex))

    return {
      samples,
      initialSource: samples[0],
      finalGestureSource,
      settledSource: samples.at(-1),
      finalFrameLatencyMs,
      aggregator: heatmap._aggregator?.constructor?.name ?? null,
    }
  }, wheelSteps)

  console.log(
    JSON.stringify(
      compactOutput
        ? {
            samples: report.samples.map(
              ({
                phase,
                index,
                zoom,
                cellSize,
                maxIntensity,
                sourceCount,
              }) => ({
                phase,
                index,
                zoom,
                cellSize,
                maxIntensity,
                sourceCount,
              }),
            ),
            finalFrameLatencyMs: report.finalFrameLatencyMs,
            aggregator: report.aggregator,
            requestedPointCount,
          }
        : report,
      null,
      2,
    ),
  )

  const gestureSources = new Set(
    report.samples
      .filter((sample) => sample.phase === "gesture")
      .map((sample) => `${sample.sourceCount}:${sample.sourceHash}`),
  )
  const initialSourceKey = `${report.initialSource.sourceCount}:${report.initialSource.sourceHash}`
  const finalGestureSourceKey = `${report.finalGestureSource.sourceCount}:${report.finalGestureSource.sourceHash}`
  const settledSourceKey = `${report.settledSource.sourceCount}:${report.settledSource.sourceHash}`
  const changedDuringGesture =
    gestureSources.size > 1 || !gestureSources.has(initialSourceKey)
  const changedAfterGesture = settledSourceKey !== finalGestureSourceKey
  const rawStrategy = requestedPointCount <= 16_384
  const settlingMaxima = report.samples
    .filter((sample) => sample.phase === "settling")
    .map((sample) => sample.maxIntensity)
  const initialMax = report.finalGestureSource.maxIntensity
  const settledMax = report.settledSource.maxIntensity
  const normalizationDirection = Math.sign(settledMax - initialMax)
  const normalizationRatio =
    Math.max(initialMax, settledMax) / Math.min(initialMax, settledMax)

  if (report.aggregator !== "WorkerAggregator") {
    throw new Error(`unexpected aggregation path: ${report.aggregator}`)
  }
  if (rawStrategy && changedDuringGesture) {
    throw new Error("raw zoom source changed during the gesture")
  }
  if (
    rawStrategy &&
    report.samples.some(
      (sample) =>
        sample.sourceCount !== requestedPointCount ||
        sample.pending ||
        sample.busy,
    )
  ) {
    throw new Error("raw zoom path scheduled aggregation work")
  }
  if (!rawStrategy && !changedDuringGesture) {
    throw new Error("aggregation source stayed fixed throughout the gesture")
  }
  if (changedAfterGesture) {
    throw new Error("aggregation source changed after scrolling settled")
  }
  if (report.settledSource.busy) {
    throw new Error("aggregation remained busy after the settle deadline")
  }
  if (report.settledSource.normalizing) {
    throw new Error("normalization remained busy after the settle deadline")
  }
  if (
    rawStrategy &&
    settlingMaxima.some(
      (value, index) =>
        index > 0 &&
        Math.sign(value - settlingMaxima[index - 1]) !==
          normalizationDirection &&
        value !== settlingMaxima[index - 1],
    )
  ) {
    throw new Error("normalization correction changed direction")
  }
  if (rawStrategy && normalizationRatio > 1.1) {
    throw new Error(
      `zoom normalization correction exceeded budget: ${normalizationRatio}`,
    )
  }
  if (browserErrors.length > 0) {
    throw new Error(`browser errors: ${browserErrors.join(" | ")}`)
  }
  console.log("continuous aggregation check: passed")
} finally {
  await browser.close()
}
