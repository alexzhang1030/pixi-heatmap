import puppeteer from 'puppeteer-core'

const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'

const browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new', args: ['--window-size=1280,1100'] })
const page = await browser.newPage()
await page.setViewport({ width: 1280, height: 1100 })
page.on('pageerror', (e) => console.log('[pageerror]', e.message))

await page.goto('http://localhost:3000/', { waitUntil: 'domcontentloaded', timeout: 60_000 })
await new Promise((r) => setTimeout(r, 10_000))

await page.evaluate(() => {
  const btn = [...document.querySelectorAll('#interaction button')].find((b) => b.textContent.trim().toLowerCase() === 'webgpu')
  btn.click()
})
await new Promise((r) => setTimeout(r, 10_000))
console.log('renderer:', await page.evaluate(() => window.__hm?.app?.renderer?.name))

await page.evaluate(() => {
  const el = document.querySelector('#interaction .overflow-hidden')
  window.scrollTo({ top: el.getBoundingClientRect().top + window.scrollY - 16, behavior: 'instant' })
})
await new Promise((r) => setTimeout(r, 2500))
await page.screenshot({ path: 'scripts/vp4-webgpu.png' })
console.log('saved vp4-webgpu')
await browser.close()
