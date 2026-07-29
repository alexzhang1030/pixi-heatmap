import puppeteer from "puppeteer-core"

import { CHROME } from "./lib/browser.mjs"

const docsUrl = process.env.DOCS_URL ?? "http://127.0.0.1:3000/#interaction"
const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: "new",
  args: ["--window-size=1280,1000"],
})
const page = await browser.newPage()

await page.setViewport({ width: 1280, height: 1000 })

try {
  await page.goto(docsUrl, {
    waitUntil: "networkidle2",
    timeout: 60_000,
  })
  await page.waitForFunction(() => globalThis.__hm?.heatmap, {
    timeout: 60_000,
  })

  const report = await page.evaluate(() => {
    const navigation = [...document.querySelectorAll("header nav a")].map(
      (link) => ({
        href: link.getAttribute("href"),
        label: link.textContent?.trim(),
      }),
    )
    const sections = [...document.querySelectorAll("main > section")].map(
      (section) => ({
        id: section.id,
        heading: section.querySelector("h2")?.textContent?.trim() ?? null,
      }),
    )
    const interaction = document.querySelector("#interaction")
    const code = interaction?.querySelector(
      '[data-testid="interaction-code"] [data-active="true"] .code-block',
    )
    const pre = code?.querySelector("pre")
    const codeBounds = code?.getBoundingClientRect()
    const codeStyle = code ? getComputedStyle(code) : null

    return {
      navigation,
      sections,
      interactionCode: {
        exists: Boolean(code),
        lineCount: pre?.textContent?.split("\n").length ?? 0,
        height: codeBounds?.height ?? 0,
        display: codeStyle?.display ?? null,
        visibility: codeStyle?.visibility ?? null,
        disclosureAncestor: Boolean(code?.closest("details")),
      },
    }
  })

  console.log(JSON.stringify(report, null, 2))

  const removedTargets = new Set(["#playground", "#examples"])
  const removedHeadings = new Set(["Playground", "Real-world data"])
  const interactionCode = report.interactionCode

  if (
    report.navigation.some((link) => removedTargets.has(link.href)) ||
    report.sections.some(
      (section) =>
        removedTargets.has(`#${section.id}`) ||
        removedHeadings.has(section.heading),
    )
  ) {
    throw new Error("retired docs sections are still present")
  }
  if (
    !interactionCode.exists ||
    interactionCode.lineCount < 25 ||
    interactionCode.height < 300 ||
    interactionCode.display === "none" ||
    interactionCode.visibility !== "visible" ||
    interactionCode.disclosureAncestor
  ) {
    throw new Error(
      `interaction driver code is not fully open: ${JSON.stringify(interactionCode)}`,
    )
  }
} finally {
  await browser.close()
}
