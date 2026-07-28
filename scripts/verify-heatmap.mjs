import { writeFileSync } from "node:fs"

import puppeteer from "puppeteer-core"

import { CHROME } from "./lib/browser.mjs"

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: "new",
  args: ["--enable-unsafe-webgpu", "--window-size=1280,1000"],
})

const page = await browser.newPage()

await page.setViewport({ width: 1280, height: 1000 })

const consoleErrors = []

page.on("console", (msg) => {
  if (msg.type() === "error") {
    consoleErrors.push(`[console] ${msg.text()}`)
  }
})
page.on("pageerror", (error) => {
  consoleErrors.push(`[pageerror] ${error.stack ?? error.message}`)
})

await page.goto("http://localhost:3000/", {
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

async function measure(label, backend) {
  const selection = await page.evaluate((requestedBackend) => {
    const section = document.querySelector("#playground")
    const playground = globalThis.__playground

    if (playground.backend === requestedBackend) {
      return { changed: false, previousUid: playground.heatmap.uid }
    }

    const target = [...(section?.querySelectorAll("button") ?? [])].find(
      (button) => button.textContent?.trim().toLowerCase() === requestedBackend,
    )

    if (!target) throw new Error(`missing ${requestedBackend} backend button`)

    const previousUid = playground.heatmap.uid

    target.click()

    return { changed: true, previousUid }
  }, backend)

  if (selection.changed) {
    await page.waitForFunction(
      (requestedBackend, previousUid) =>
        globalThis.__playground?.backend === requestedBackend &&
        globalThis.__playground?.heatmap?.uid !== previousUid,
      { timeout: 60_000 },
      backend,
      selection.previousUid,
    )
  }

  await page.waitForFunction(
    (requestedBackend) => {
      const playground = globalThis.__playground
      const heatmap = playground?.heatmap

      return (
        playground?.backend === requestedBackend &&
        heatmap?._store.count > 0 &&
        Boolean(heatmap?._rt) &&
        heatmap?._rtDirty === false
      )
    },
    { timeout: 60_000 },
    backend,
  )
  await page.evaluate(
    () =>
      new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(resolve)),
      ),
  )

  const result = await page.evaluate(async () => {
    const section = document.querySelector("#playground")
    const { app, backend, heatmap } = globalThis.__playground
    // Readback via extract.base64 → PNG data URL → HTMLImageElement → 2d
    // canvas. This works on both backends; extract.pixels is unreliable on
    // WebGPU in headless Chrome (drawImage of a WebGPU canvas yields zeros).
    const dataUrl = await app.renderer.extract.base64(app.stage)
    const img = new Image()

    await new Promise((resolve, reject) => {
      img.onload = resolve
      img.onerror = () => reject(new Error("extract image decode failed"))
      img.src = dataUrl
    })

    const canvas = document.createElement("canvas")

    canvas.width = img.naturalWidth
    canvas.height = img.naturalHeight

    const ctx = canvas.getContext("2d")

    if (!ctx) throw new Error("2d verification context is unavailable")

    ctx.drawImage(img, 0, 0)

    const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data
    let colored = 0
    let maxA = 0

    for (let i = 0; i < data.length; i += 4) {
      if (data[i + 3] > 8) colored++
      if (data[i + 3] > maxA) maxA = data[i + 3]
    }

    const stats = [...(section?.querySelectorAll("span") ?? [])].find((span) =>
      /fps/.test(span.textContent ?? ""),
    )?.parentElement?.textContent

    return {
      backend,
      renderer: app.renderer.constructor.name,
      rendererType: app.renderer.type,
      stats,
      totalPixels: data.length / 4,
      coloredPixels: colored,
      coloredPct: ((colored / (data.length / 4)) * 100).toFixed(2) + "%",
      maxAlpha: maxA,
      resolution: heatmap.currentResolution ?? null,
      dataUrl,
    }
  })
  const { dataUrl, ...report } = result

  if (dataUrl) {
    const base64 = dataUrl.split(",")[1]

    writeFileSync(`scripts/proof-${backend}.png`, Buffer.from(base64, "base64"))
    report.proof = `scripts/proof-${backend}.png`
  }

  console.log(`=== ${label} ===`)
  console.log(JSON.stringify(report, null, 2))

  return report
}

const results = [
  await measure("webgl", "webgl"),
  await measure("webgpu", "webgpu"),
]

await browser.close()

for (const result of results) {
  const expectedRendererType = result.backend === "webgl" ? 1 : 2

  if (
    result.coloredPixels < 100 ||
    result.maxAlpha === 0 ||
    result.rendererType !== expectedRendererType
  ) {
    throw new Error(`pixel verification failed: ${JSON.stringify(result)}`)
  }
}

if (consoleErrors.length > 0) {
  throw new Error(`browser errors: ${consoleErrors.join(" | ")}`)
}

console.log("browser errors: 0")
