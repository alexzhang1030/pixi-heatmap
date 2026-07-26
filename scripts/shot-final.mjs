import { openDocsPage } from "./lib/browser.mjs"

const { browser, page } = await openDocsPage()
await page.waitForFunction(
  () => window.__earth && window.__earth.heatmap && window.__rw,
  { timeout: 60_000 },
)
await new Promise((r) => setTimeout(r, 6000))

async function shot(sel, name) {
  await page.evaluate((s) => {
    const el = document.querySelector(s)
    el.scrollIntoView({ block: "center", behavior: "instant" })
  }, sel)

  if (name === "earth") {
    await page.waitForFunction(() => window.__earth?.ingested >= 5_000_000, {
      timeout: 30_000,
    })
  } else {
    await new Promise((resolve) => setTimeout(resolve, 400))
  }

  const clip = await page.evaluate((s) => {
    const el = document.querySelector(s)
    const r = el.getBoundingClientRect()
    return { x: r.x, y: r.y + window.scrollY, width: r.width, height: r.height }
  }, sel)
  await page.screenshot({ path: `scripts/final-${name}.png`, clip })
  console.log(name)
}

await shot("header", "header")
await shot("main > section:first-of-type", "hero")
await shot("#stress .overflow-hidden", "earth")
await browser.close()
