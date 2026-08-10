import puppeteer from "puppeteer-core"

export const CHROME =
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"

export function isIgnorableBrowserConsoleError(text) {
  const normalized = text.toLowerCase()

  return (
    normalized.includes("experimentalwarning") &&
    normalized.includes("--localstorage-file")
  )
}

export function collectBrowserErrors(page) {
  const errors = []

  page.on("console", (message) => {
    if (
      message.type() === "error" &&
      !isIgnorableBrowserConsoleError(message.text())
    ) {
      errors.push(`[console] ${message.text()}`)
    }
  })
  page.on("pageerror", (error) => {
    errors.push(`[pageerror] ${error.message}`)
  })

  return errors
}

/**
 * Launches Chrome, opens the docs page and waits until the Interaction demo's
 * debug hook is live. Retries with a reload —
 * the dev server occasionally takes >60s on a cold transform.
 */
export async function openDocsPage() {
  const browser = await puppeteer.launch({
    executablePath: CHROME,
    headless: "new",
    args: ["--window-size=1280,1100"],
  })
  const page = await browser.newPage()
  await page.setViewport({ width: 1280, height: 1100 })
  page.on("pageerror", (e) => console.log("[pageerror]", e.message))

  for (let attempt = 0; attempt < 3; attempt++) {
    await page.goto("http://localhost:3000/", {
      waitUntil: "domcontentloaded",
      timeout: 60_000,
    })
    const ok = await page
      .waitForFunction(() => window.__hm && window.__hm.camera, {
        timeout: 45_000,
        polling: 500,
      })
      .then(() => true)
      .catch(() => false)
    if (ok) return { browser, page }
    console.log("hook not ready, reloading…")
  }
  throw new Error("docs page never initialized window.__hm.camera")
}

/** Scrolls the demo canvas into view (best effort; some flows reset scroll). */
export async function scrollToDemo(page) {
  await page.evaluate(() => {
    const el = document.querySelector("#interaction .overflow-hidden")
    if (el)
      window.scrollTo({
        top: el.getBoundingClientRect().top + window.scrollY - 16,
        behavior: "instant",
      })
  })
}
