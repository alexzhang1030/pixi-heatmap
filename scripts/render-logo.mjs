/** Renders docs/public/logo.svg to a 512×512 PNG (README / og:image). */
import puppeteer from 'puppeteer-core'
import { CHROME } from './lib/browser.mjs'

const browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new' })
const page = await browser.newPage()
await page.setViewport({ width: 512, height: 512, deviceScaleFactor: 1 })
await page.goto(new URL('../docs/public/logo.svg', import.meta.url).href)
await page.screenshot({
  path: new URL('../docs/public/logo.png', import.meta.url).pathname,
  omitBackground: true,
  clip: { x: 0, y: 0, width: 512, height: 512 },
})
await browser.close()
console.log('docs/public/logo.png')
