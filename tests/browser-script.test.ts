import { describe, expect, it } from "vitest"

const browserModuleUrl = new URL("../scripts/lib/browser.mjs", import.meta.url)
  .href
const browserModule = await import(/* @vite-ignore */ browserModuleUrl)
const isIgnorableBrowserConsoleError =
  browserModule.isIgnorableBrowserConsoleError as (text: string) => boolean

describe("browser regression scripts", () => {
  it.each([
    "ExperimentalWarning: localStorage is not available because --localstorage-file was not provided.",
    "ExperimentalWarning: `--localstorage-file` was provided without a valid path",
  ])("ignores the Node localStorage warning: %s", (message) => {
    expect(isIgnorableBrowserConsoleError(message)).toBe(true)
  })

  it("retains actionable browser errors", () => {
    expect(
      isIgnorableBrowserConsoleError(
        "Error: invalid --localstorage-file configuration",
      ),
    ).toBe(false)
    expect(
      isIgnorableBrowserConsoleError("ReferenceError: localStorage is missing"),
    ).toBe(false)
  })
})
