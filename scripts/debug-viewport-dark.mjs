import puppeteer from 'puppeteer-core'

const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'

const browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new', args: ['--window-size=1280,1100'] })
const page = await browser.newPage()
await page.setViewport({ width: 1280, height: 1100 })
await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'dark' }])
page.on('pageerror', (e) => console.log('[pageerror]', e.message))

await page.goto('http://localhost:3000/', { waitUntil: 'domcontentloaded', timeout: 60_000 })
await new Promise((r) => setTimeout(r, 10_000))

await page.evaluate(() => {
  const el = document.querySelector('#interaction .overflow-hidden')
  window.scrollTo({ top: el.getBoundingClientRect().top + window.scrollY - 16, behavior: 'instant' })
})
await new Promise((r) => setTimeout(r, 3000))
await page.screenshot({ path: 'scripts/vp5-dark.png' })
console.log('saved vp5-dark')
await browser.close()
