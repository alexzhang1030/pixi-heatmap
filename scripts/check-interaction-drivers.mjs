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

await page.setViewport({ width: 1280, height: 1000 })
page.on("console", (message) => {
  if (message.type() === "error") {
    browserErrors.push(`[console] ${message.text()}`)
  }
})
page.on("pageerror", (error) => {
  browserErrors.push(`[pageerror] ${error.message}`)
})

async function selectDriver(driver) {
  const previousApp = await page.evaluate(() => globalThis.__hm?.app)

  await page.evaluate(
    (name) => {
      const control = document.querySelector(
        '[data-testid="interaction-driver"]',
      )
      const button = [...control.querySelectorAll("button")].find(
        (candidate) => candidate.textContent?.trim() === name,
      )

      button.click()
    },
    driver === "manual" ? "Manual" : "pixi-viewport",
  )
  await page.waitForFunction(
    (name, oldApp) =>
      globalThis.__hm?.driver === name && globalThis.__hm?.app !== oldApp,
    { timeout: 60_000 },
    driver,
    previousApp,
  )
}

async function readState() {
  return page.evaluate(() => {
    const hook = globalThis.__hm
    const activeCode = document.querySelector(
      '[data-testid="interaction-code"] [data-active="true"]',
    )
    const cleanCode = activeCode?.cloneNode(true)

    cleanCode
      ?.querySelectorAll(".twoslash-popup-container")
      .forEach((popup) => popup.remove())
    const code = cleanCode?.querySelector("pre")?.textContent ?? ""
    const selected = [
      ...document.querySelectorAll('[data-testid="interaction-driver"] button'),
    ].find((button) => button.getAttribute("aria-pressed") === "true")

    return {
      driver: hook.driver,
      selected: selected?.textContent?.trim(),
      pointCount: hook.heatmap._store.count,
      scale: hook.camera.scale,
      rotation: hook.camera.rotation,
      code,
      twoslashHoverCount: document.querySelectorAll(
        '[data-testid="interaction-code"] [data-active="true"] .twoslash-hover',
      ).length,
    }
  })
}

try {
  await page.goto(docsUrl, {
    waitUntil: "networkidle2",
    timeout: 60_000,
  })
  await page.waitForFunction(() => globalThis.__hm?.heatmap, {
    timeout: 60_000,
  })
  await page.evaluate(() =>
    document
      .querySelector("#interaction")
      ?.scrollIntoView({ block: "start", behavior: "instant" }),
  )

  await selectDriver("manual")
  const manualBefore = await readState()
  await page.evaluate(() => {
    const { camera } = globalThis.__hm
    const center = {
      x: camera.screenWidth / 2,
      y: camera.screenHeight / 2,
    }

    camera.panBy(24, -12)
    camera.zoomBy(1.2, center.x, center.y)
    camera.rotate(Math.PI / 12)
  })
  const manualAfter = await readState()

  await selectDriver("viewport")
  const viewport = await readState()

  const report = { manualBefore, manualAfter, viewport, browserErrors }

  console.log(JSON.stringify(report, null, 2))

  if (
    manualBefore.driver !== "manual" ||
    manualBefore.selected !== "Manual" ||
    manualBefore.pointCount !== 149_994 ||
    !manualBefore.code.includes("heatmap.zoomBy")
  ) {
    throw new Error("manual interaction driver contract failed")
  }
  if (
    manualAfter.scale <= manualBefore.scale ||
    manualAfter.rotation === manualBefore.rotation
  ) {
    throw new Error("manual interaction driver stayed static")
  }
  if (
    viewport.driver !== "viewport" ||
    viewport.selected !== "pixi-viewport" ||
    viewport.pointCount !== 149_994 ||
    !viewport.code.includes("new Viewport") ||
    viewport.twoslashHoverCount === 0
  ) {
    throw new Error("pixi-viewport interaction driver contract failed")
  }
  if (browserErrors.length > 0) {
    throw new Error(`browser errors: ${browserErrors.join(" | ")}`)
  }
} finally {
  await browser.close()
}
