import puppeteer from "puppeteer-core"

import { CHROME } from "./lib/browser.mjs"

const url = process.argv[2] ?? "http://127.0.0.1:3000/"
const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: "new",
  args: ["--window-size=1280,1100"],
})
const page = await browser.newPage()

await page.setViewport({ width: 1280, height: 1100 })

try {
  await page.goto(url, {
    waitUntil: "domcontentloaded",
    timeout: 60_000,
  })
  await page.waitForFunction(
    () =>
      [...document.querySelectorAll("span")].filter((element) =>
        element.textContent?.includes("ms update"),
      ).length === 2,
    { timeout: 60_000 },
  )

  const metrics = await page.evaluate(() =>
    [...document.querySelectorAll("span")]
      .map((element) => element.textContent?.trim() ?? "")
      .filter((text) => text.includes("ms update")),
  )
  const format = /^\d+\.\d{2} ms update$/

  console.log(JSON.stringify({ metrics }))

  if (metrics.some((metric) => !format.test(metric))) {
    throw new Error(`update metric format failed: ${JSON.stringify(metrics)}`)
  }
} finally {
  await browser.close()
}
