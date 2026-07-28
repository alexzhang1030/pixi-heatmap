import puppeteer from "puppeteer-core"

import { CHROME } from "./lib/browser.mjs"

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
    (uid) => globalThis.__playground?.heatmap?.uid !== uid,
    { timeout: 60_000 },
    previousHeatmapUid,
  )
  await page.waitForFunction(
    () => {
      const heatmap = globalThis.__playground?.heatmap

      return (
        heatmap?._aggTailStart > 0 &&
        heatmap?._autoMaxSourceCount > 0 &&
        heatmap?._aggregationZoomPending === false
      )
    },
    { timeout: 60_000 },
  )

  const report = await page.evaluate(async () => {
    const heatmap = globalThis.__playground.heatmap
    const canvas = globalThis.__playground.app.canvas
    const rect = canvas.getBoundingClientRect()
    const centerX = rect.left + rect.width / 2
    const centerY = rect.top + rect.height / 2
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
        sourceCount,
        sourceHash,
        pending: heatmap._aggregationZoomPending,
        busy:
          heatmap._aggregationZoomPending ||
          heatmap._fullAggregationPending ||
          heatmap._appendsSinceSync,
      }
    }
    const samples = [read("baseline", 0)]

    for (let index = 1; index <= 12; index++) {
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
    samples.push(read("final-frame", 13))
    const finalGestureSource = samples.at(-1)
    const finalFrameLatencyMs = performance.now() - finalWheelAt
    const settleDeadline = performance.now() + 2_000

    while (
      (heatmap._aggregationZoomPending ||
        heatmap._fullAggregationPending ||
        heatmap._appendsSinceSync) &&
      performance.now() < settleDeadline
    ) {
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    samples.push(read("settled", 14))

    return {
      samples,
      initialSource: samples[0],
      finalGestureSource,
      settledSource: samples.at(-1),
      finalFrameLatencyMs,
      aggregator: heatmap._aggregator?.constructor?.name ?? null,
    }
  })

  console.log(JSON.stringify(report, null, 2))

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

  if (report.aggregator !== "WorkerAggregator") {
    throw new Error(`unexpected aggregation path: ${report.aggregator}`)
  }
  if (!changedDuringGesture) {
    throw new Error("aggregation source stayed fixed throughout the gesture")
  }
  if (changedAfterGesture) {
    throw new Error("aggregation source changed after scrolling settled")
  }
  if (report.settledSource.busy) {
    throw new Error("aggregation remained busy after the settle deadline")
  }
  if (browserErrors.length > 0) {
    throw new Error(`browser errors: ${browserErrors.join(" | ")}`)
  }
  console.log("continuous aggregation check: passed")
} finally {
  await browser.close()
}
