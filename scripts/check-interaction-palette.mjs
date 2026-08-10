import puppeteer from "puppeteer-core"

import { CHROME, collectBrowserErrors } from "./lib/browser.mjs"

const docsUrl = process.env.DOCS_URL ?? "http://127.0.0.1:3000/#interaction"
const screenshotPath = process.argv[2]
const defaultPalette = ["#0000ff", "#00ffff", "#ffff00", "#ff0000"]
const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: "new",
  args: ["--window-size=1280,1000"],
})
const page = await browser.newPage()
const browserErrors = collectBrowserErrors(page)

await page.setViewport({ width: 1280, height: 1000 })

try {
  await page.goto(docsUrl, {
    waitUntil: "networkidle2",
    timeout: 60_000,
  })
  await page.waitForFunction(
    () =>
      globalThis.__hm?.heatmap &&
      document.querySelectorAll(
        '[data-testid="interaction-palette"] input[type="color"]',
      ).length === 4,
    { timeout: 60_000 },
  )

  const readState = () =>
    page.evaluate(() => {
      const control = document.querySelector(
        '[data-testid="interaction-palette"]',
      )
      const colors = [...control.querySelectorAll('input[type="color"]')].map(
        (input) => input.value,
      )
      const defaultButton = [...control.querySelectorAll("button")].find(
        (button) => button.textContent?.trim() === "Default",
      )
      const preview = control.querySelector('div[aria-hidden="true"]')
      const previewStyle = preview ? getComputedStyle(preview) : null

      return {
        colors,
        gradient: { ...globalThis.__hm.heatmap._options.gradient },
        previewBackgroundRepeat: previewStyle?.backgroundRepeat ?? null,
        previewBackgroundOrigin: previewStyle?.backgroundOrigin ?? null,
        defaultDisabled: defaultButton?.disabled ?? null,
        sameHeatmap:
          globalThis.__interactionPaletteHeatmap === globalThis.__hm.heatmap,
      }
    })

  await page.evaluate(() => {
    globalThis.__interactionPaletteHeatmap = globalThis.__hm.heatmap
  })
  const initial = await readState()

  await page.evaluate(() => {
    const input = document.querySelector(
      '[data-testid="interaction-palette"] input[type="color"]',
    )

    input.value = "#123456"
    input.dispatchEvent(new Event("input", { bubbles: true }))
  })
  await page.waitForFunction(
    () => globalThis.__hm.heatmap._options.gradient[0.25] === "#123456",
  )
  const edited = await readState()

  await page.evaluate(() => {
    const control = document.querySelector(
      '[data-testid="interaction-palette"]',
    )
    const button = [...control.querySelectorAll("button")].find(
      (candidate) => candidate.textContent?.trim() === "Randomize",
    )

    button.click()
  })
  await page.waitForFunction(
    (defaults) => {
      const colors = [
        ...document.querySelectorAll(
          '[data-testid="interaction-palette"] input[type="color"]',
        ),
      ].map((input) => input.value)

      return colors.some((color, index) => color !== defaults[index])
    },
    {},
    defaultPalette,
  )
  const randomized = await readState()

  await page.evaluate(() => {
    const control = document.querySelector(
      '[data-testid="interaction-palette"]',
    )
    const button = [...control.querySelectorAll("button")].find(
      (candidate) => candidate.textContent?.trim() === "Default",
    )

    button.click()
  })
  await page.waitForFunction(
    (defaults) => {
      const colors = [
        ...document.querySelectorAll(
          '[data-testid="interaction-palette"] input[type="color"]',
        ),
      ].map((input) => input.value)

      return colors.every((color, index) => color === defaults[index])
    },
    {},
    defaultPalette,
  )
  const restored = await readState()
  const accessibility = await page.evaluate(() => {
    const control = document.querySelector(
      '[data-testid="interaction-palette"]',
    )

    return {
      inputLabels: [...control.querySelectorAll('input[type="color"]')].map(
        (input) => input.getAttribute("aria-label"),
      ),
      buttons: [...control.querySelectorAll("button")].map((button) =>
        button.textContent?.trim(),
      ),
    }
  })

  await page.evaluate(() => {
    document
      .querySelector("#interaction")
      ?.scrollIntoView({ block: "start", behavior: "instant" })
  })
  if (screenshotPath) {
    const demo = await page.$("#interaction .overflow-hidden")

    if (!demo) throw new Error("interaction demo is missing")
    await demo.screenshot({ path: screenshotPath })
  }

  await page.setViewport({ width: 320, height: 900 })
  const responsive = await page.evaluate(() => {
    const control = document.querySelector(
      '[data-testid="interaction-palette"]',
    )
    const bounds = control.getBoundingClientRect()
    const children = [...control.children].map((child) => {
      const rect = child.getBoundingClientRect()

      return { left: rect.left, right: rect.right }
    })

    return {
      controlWidth: bounds.width,
      overflowWidth: control.scrollWidth - control.clientWidth,
      childrenInside: children.every(
        (child) =>
          child.left >= bounds.left - 1 && child.right <= bounds.right + 1,
      ),
    }
  })
  const report = {
    initial,
    edited,
    randomized,
    restored,
    accessibility,
    responsive,
  }

  console.log(JSON.stringify(report, null, 2))

  const initialGradient = initial.gradient
  const expectedInitialGradient = {
    0: "transparent",
    0.25: "blue",
    0.5: "cyan",
    0.75: "yellow",
    1: "red",
  }
  const randomColors = randomized.colors
  const randomGradient = randomized.gradient
  const restoredGradient = restored.gradient

  if (JSON.stringify(initial.colors) !== JSON.stringify(defaultPalette)) {
    throw new Error(`interaction palette did not start at default: ${report}`)
  }
  if (initial.previewBackgroundRepeat !== "no-repeat") {
    throw new Error(
      `interaction palette preview repeats its gradient: ${initial.previewBackgroundRepeat}`,
    )
  }
  if (initial.previewBackgroundOrigin !== "border-box") {
    throw new Error(
      `interaction palette preview misses its border cap: ${initial.previewBackgroundOrigin}`,
    )
  }
  if (
    Object.entries(expectedInitialGradient).some(
      ([stop, color]) => initialGradient[stop] !== color,
    )
  ) {
    throw new Error(
      `interaction layer did not use the public default gradient: ${JSON.stringify(initialGradient)}`,
    )
  }
  if (
    edited.colors[0] !== "#123456" ||
    edited.gradient[0.25] !== "#123456" ||
    edited.defaultDisabled
  ) {
    throw new Error(`interaction palette edit did not reach the LUT: ${report}`)
  }
  if (
    new Set(randomColors).size !== 4 ||
    randomColors.some((color) => !/^#[0-9a-f]{6}$/.test(color)) ||
    randomColors.some(
      (color, index) => randomGradient[[0.25, 0.5, 0.75, 1][index]] !== color,
    )
  ) {
    throw new Error(`interaction random palette is invalid: ${report}`)
  }
  if (
    JSON.stringify(restored.colors) !== JSON.stringify(defaultPalette) ||
    !restored.defaultDisabled ||
    [0.25, 0.5, 0.75, 1].some(
      (stop, index) => restoredGradient[stop] !== defaultPalette[index],
    )
  ) {
    throw new Error(`interaction default palette was not restored: ${report}`)
  }
  if (!edited.sameHeatmap || !randomized.sameHeatmap || !restored.sameHeatmap) {
    throw new Error(`interaction palette rebuilt the heatmap: ${report}`)
  }
  if (
    accessibility.inputLabels.some((label) => !label) ||
    accessibility.buttons.join(",") !== "Randomize,Default"
  ) {
    throw new Error(`interaction palette controls lack labels: ${report}`)
  }
  if (responsive.overflowWidth > 1 || !responsive.childrenInside) {
    throw new Error(`interaction palette overflows at 320px: ${report}`)
  }
  if (browserErrors.length > 0) {
    throw new Error(`browser errors: ${browserErrors.join(" | ")}`)
  }
} finally {
  await browser.close()
}
