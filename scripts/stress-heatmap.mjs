import { writeFileSync } from "node:fs"

import puppeteer from "puppeteer-core"

import { CHROME } from "./lib/browser.mjs"

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: "new",
  args: ["--enable-unsafe-webgpu", "--window-size=1280,1000"],
})
const page = await browser.newPage()
const errors = []

await page.setViewport({ width: 1280, height: 1000 })
page.on("console", (message) => {
  if (message.type() === "error") errors.push(`[console] ${message.text()}`)
})
page.on("pageerror", (error) => errors.push(`[pageerror] ${error.message}`))

await page.goto("http://localhost:3000/", {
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

async function snap(name) {
  const dataUrl = await page.evaluate(async () => {
    const { app } = globalThis.__playground

    return app.renderer.extract.base64(app.stage)
  })

  writeFileSync(name, Buffer.from(dataUrl.split(",")[1], "base64"))
}

async function stats() {
  return page.evaluate(() => {
    const section = document.querySelector("#playground")

    return [...(section?.querySelectorAll("span") ?? [])].find((span) =>
      /fps/.test(span.textContent ?? ""),
    )?.parentElement?.textContent
  })
}

async function selectButton(text, state, value) {
  await page.evaluate((label) => {
    const section = document.querySelector("#playground")
    const button = [...(section?.querySelectorAll("button") ?? [])].find(
      (candidate) =>
        candidate.textContent?.trim().toLowerCase() === label.toLowerCase(),
    )

    if (!button) throw new Error(`missing playground button: ${label}`)
    button.click()
  }, text)
  await page.waitForFunction(
    ({ property, expected }) =>
      globalThis.__playground?.[property] === expected,
    { timeout: 60_000 },
    { property: state, expected: value },
  )
}

async function setPointSlider(value) {
  await page.evaluate((nextValue) => {
    const slider = document.querySelector('#playground input[type="range"]')
    const setter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )?.set

    if (!(slider instanceof HTMLInputElement) || !setter) {
      throw new Error("missing playground point slider")
    }

    setter.call(slider, String(nextValue))
    slider.dispatchEvent(new Event("input", { bubbles: true }))
  }, value)
}

for (const backend of ["webgl", "webgpu"]) {
  await selectButton(backend, "backend", backend)
  await setPointSlider(100)
  await new Promise((resolve) => setTimeout(resolve, 4_000))

  console.log(`${backend} 150k static:`, await stats())
  await snap(`scripts/stress-${backend}-150k.png`)

  await selectButton("Mouse trail", "mode", "trail")
  await new Promise((resolve) => setTimeout(resolve, 1_500))

  const canvas = await page.$("#playground canvas")
  const box = await canvas?.boundingBox()

  if (!box) throw new Error("missing playground canvas")

  await page.mouse.move(box.x + box.width * 0.3, box.y + box.height * 0.5)
  await page.mouse.move(box.x + box.width * 0.7, box.y + box.height * 0.55, {
    steps: 30,
  })
  await new Promise((resolve) => setTimeout(resolve, 2_000))

  console.log(`${backend} trail:`, await stats())
  await snap(`scripts/stress-${backend}-trail.png`)
  await selectButton("Static dataset", "mode", "static")
}

await browser.close()

if (errors.length > 0) {
  throw new Error(`browser errors: ${errors.join(" | ")}`)
}

console.log("browser errors: 0")
