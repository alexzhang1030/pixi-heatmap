import puppeteer from "puppeteer-core"

import { CHROME } from "./lib/browser.mjs"

const url = process.argv[2] ?? "http://127.0.0.1:3000/"
const tolerance = 0.35

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: "new",
  args: ["--window-size=1280,1000"],
})
const page = await browser.newPage()

await page.setViewport({
  width: 1280,
  height: 1000,
  deviceScaleFactor: 2,
})

try {
  let ready = false

  for (let attempt = 0; attempt < 3 && !ready; attempt++) {
    try {
      await page.goto(url, {
        waitUntil: "domcontentloaded",
        timeout: 60_000,
      })
      await page.waitForFunction(() => window.__hero?.heatmap, {
        timeout: 60_000,
      })
      await new Promise((resolve) => setTimeout(resolve, 500))
      ready = await page.evaluate(() => Boolean(window.__hero?.heatmap))
    } catch {
      ready = false
    }
  }
  if (!ready) throw new Error("hero demo did not initialize")

  await page.evaluate(() => {
    Math.random = () => 0.5
    const canvas = window.__hero.app.canvas
    canvas.parentElement.scrollIntoView({
      block: "center",
      behavior: "instant",
    })
  })

  async function measure(label, scale) {
    await page.evaluate((nextScale) => {
      const { app, heatmap } = window.__hero
      const host = app.canvas.parentElement

      host.style.transformOrigin = "0 0"
      host.style.transform = `scale(${nextScale})`
      heatmap.clear()
    }, scale)
    await page.evaluate(
      () =>
        new Promise((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(resolve)),
        ),
    )

    const target = await page.evaluate(() => {
      const { app } = window.__hero
      const rect = app.canvas.getBoundingClientRect()

      return {
        clientX: rect.left + rect.width * 0.73,
        clientY: rect.top + rect.height * 0.61,
      }
    })

    await page.mouse.move(target.clientX, target.clientY)
    await new Promise((resolve) => setTimeout(resolve, 120))

    const sample = await page.evaluate(({ clientX, clientY }) => {
      const { app, heatmap } = window.__hero
      const canvasRect = app.canvas.getBoundingClientRect()
      const hostRect = app.canvas.parentElement.getBoundingClientRect()
      const store = heatmap._store
      const offset = (store.count - 1) * 3

      return {
        actual: {
          x: store.data[offset],
          y: store.data[offset + 1],
        },
        expected: {
          x:
            ((clientX - canvasRect.left) / canvasRect.width) * app.screen.width,
          y:
            ((clientY - canvasRect.top) / canvasRect.height) *
            app.screen.height,
        },
        canvasRect: {
          left: canvasRect.left,
          top: canvasRect.top,
          width: canvasRect.width,
          height: canvasRect.height,
        },
        hostRect: {
          left: hostRect.left,
          top: hostRect.top,
          width: hostRect.width,
          height: hostRect.height,
        },
        screen: {
          width: app.screen.width,
          height: app.screen.height,
        },
      }
    }, target)

    const error = {
      x: Math.abs(sample.actual.x - sample.expected.x),
      y: Math.abs(sample.actual.y - sample.expected.y),
    }

    console.log(JSON.stringify({ label, scale, error, ...sample }))

    return Math.max(error.x, error.y)
  }

  const errors = [
    await measure("bordered canvas", 1),
    await measure("scaled canvas", 0.8),
  ]
  const maxError = Math.max(...errors)

  if (maxError > tolerance) {
    throw new Error(
      `hero cursor drift ${maxError.toFixed(3)}px exceeds ${tolerance}px`,
    )
  }
} finally {
  await browser.close()
}
