import puppeteer from "puppeteer-core"

import { CHROME } from "./lib/browser.mjs"

const docsUrl = process.env.DOCS_URL ?? "http://127.0.0.1:3000/#interaction"
const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: "new",
  args: ["--window-size=1280,1000"],
})
const page = await browser.newPage()
const browserErrors = []
const heldTileRequests = []
let holdTileRequests = false
let resolveFirstHeldTile

await page.setViewport({ width: 1280, height: 1000 })
page.on("console", (message) => {
  if (message.type() === "error") {
    browserErrors.push(`[console] ${message.text()}`)
  }
})
page.on("pageerror", (error) => {
  browserErrors.push(`[pageerror] ${error.message}`)
})
async function createTileBody(color) {
  return Buffer.from(
    await page.evaluate((fillStyle) => {
      const canvas = document.createElement("canvas")
      canvas.width = canvas.height = 32
      const context = canvas.getContext("2d")
      context.fillStyle = fillStyle
      context.fillRect(0, 0, canvas.width, canvas.height)
      return canvas.toDataURL("image/png").split(",")[1]
    }, color),
    "base64",
  )
}

const activeTileBody = await createTileBody("#ff00ff")

async function respondWithTile(request, body = activeTileBody) {
  if (request.isInterceptResolutionHandled()) return
  await request.respond({
    status: 200,
    contentType: "image/png",
    headers: {
      "access-control-allow-origin": "*",
      "cache-control": "no-store",
      "content-length": String(body.length),
    },
    body,
  })
}

await page.setRequestInterception(true)
page.on("request", (request) => {
  const isTile = request.url().startsWith("https://basemaps.cartocdn.com/")
  if (!isTile) {
    void request.continue()
    return
  }
  if (holdTileRequests) {
    heldTileRequests.push(request)
    resolveFirstHeldTile?.()
    resolveFirstHeldTile = undefined
    return
  }
  void respondWithTile(request)
})

async function readTileRatio(expected) {
  const canvas = await page.$("#interaction canvas")
  if (!canvas) throw new Error("Interaction canvas is missing")
  const screenshot = await canvas.screenshot({ type: "png" })

  return page.evaluate(
    async ({ base64, color }) => {
      const image = new Image()
      image.src = `data:image/png;base64,${base64}`
      await image.decode()

      const canvas = document.createElement("canvas")
      canvas.width = image.naturalWidth
      canvas.height = image.naturalHeight
      const context = canvas.getContext("2d", { willReadFrequently: true })
      context.drawImage(image, 0, 0)
      const pixels = context.getImageData(
        0,
        0,
        canvas.width,
        canvas.height,
      ).data
      let matching = 0

      for (let i = 0; i < pixels.length; i += 4) {
        if (
          Math.abs(pixels[i] - color[0]) < 40 &&
          Math.abs(pixels[i + 1] - color[1]) < 40 &&
          Math.abs(pixels[i + 2] - color[2]) < 40
        ) {
          matching++
        }
      }
      return matching / (pixels.length / 4)
    },
    {
      base64: Buffer.from(screenshot).toString("base64"),
      color: expected,
    },
  )
}

async function waitForTileRatio(expected, minimum, timeout = 20_000) {
  const deadline = Date.now() + timeout
  let ratio = 0
  while (Date.now() < deadline) {
    ratio = await readTileRatio(expected)
    if (ratio >= minimum) return ratio
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  throw new Error(`tile ratio stayed at ${ratio.toFixed(4)}`)
}

async function releaseHeldTiles(body) {
  let quietPasses = 0
  let released = 0
  while (quietPasses < 4) {
    const batch = heldTileRequests.splice(0)
    if (batch.length === 0) {
      quietPasses++
    } else {
      quietPasses = 0
      released += batch.length
      await Promise.all(batch.map((request) => respondWithTile(request, body)))
    }
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  holdTileRequests = false
  return released
}

try {
  await page.goto(docsUrl, {
    waitUntil: "domcontentloaded",
    timeout: 60_000,
  })
  await page.waitForFunction(() => globalThis.__hm?.driver === "viewport", {
    timeout: 60_000,
  })
  await page.evaluate(() =>
    document
      .querySelector("#interaction")
      ?.scrollIntoView({ block: "start", behavior: "instant" }),
  )

  const baselineRatio = await waitForTileRatio([255, 0, 255], 0.1)
  const firstHeldTile = new Promise((resolve) => {
    resolveFirstHeldTile = resolve
  })
  holdTileRequests = true

  await page.evaluate(() => {
    const { camera } = globalThis.__hm
    camera.zoomBy(1.7, camera.screenWidth / 2, camera.screenHeight / 2)
  })
  await Promise.race([
    firstHeldTile,
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error("zoom requested no new tiles")), 5_000),
    ),
  ])
  await page.evaluate(
    () =>
      new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(resolve)),
      ),
  )
  const transitionRatio = await readTileRatio([255, 0, 255])

  const releasedTileCount = await releaseHeldTiles(activeTileBody)
  await page.evaluate(
    () =>
      new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(resolve)),
      ),
  )
  const settledRatio = await readTileRatio([255, 0, 255])
  const minimumTransitionRatio = 0.01
  const report = {
    baselineRatio,
    transitionRatio,
    settledRatio,
    minimumTransitionRatio,
    releasedTileCount,
    browserErrors,
  }

  console.log(JSON.stringify(report, null, 2))
  if (transitionRatio < minimumTransitionRatio) {
    throw new Error("base map became empty while the next tile level loaded")
  }
  if (browserErrors.length > 0) {
    throw new Error(`browser errors: ${browserErrors.join(" | ")}`)
  }
} finally {
  await browser.close()
}
