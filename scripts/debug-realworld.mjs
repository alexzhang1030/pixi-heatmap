import puppeteer from 'puppeteer-core'

const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const URL = 'http://localhost:3000/#examples'

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: 'new',
  args: ['--window-size=1280,1000'],
})
const page = await browser.newPage()
await page.setViewport({ width: 1280, height: 1000 })
page.on('console', (m) => {
  if (m.type() === 'error') console.log('[console.error]', m.text())
})
page.on('pageerror', (e) => console.log('[pageerror]', e.message))

await page.goto(URL, { waitUntil: 'networkidle0', timeout: 60_000 })
await page.waitForFunction(() => window.__rw?.heatmap, { timeout: 30_000 })
await new Promise((r) => setTimeout(r, 2500))

const section = await page.$('#examples')
await section.evaluate((el) => el.scrollIntoView())
await new Promise((r) => setTimeout(r, 800))

async function snap(name) {
  await page.screenshot({ path: `scripts/rw-${name}.png` })
  console.log('saved', name)
}

// helper: click a control button by its text inside the examples demo
async function clickBtn(label, occurrence = 0) {
  const ok = await page.evaluate((label, occurrence) => {
    const demo = document.querySelector('#examples')
    const btns = [...demo.querySelectorAll('button')].filter((b) => b.textContent.trim() === label)
    const btn = btns[occurrence]
    if (!btn) return false
    btn.click()
    return true
  }, label, occurrence)
  if (!ok) throw new Error(`button "${label}" not found`)
  await new Promise((r) => setTimeout(r, 1500))
}

await snap('taxi-50k-thermal')
await clickBtn('Gowalla SF')
await snap('gowalla-50k-thermal')
await clickBtn('150k')
await snap('gowalla-150k-thermal')
await clickBtn('Inferno')
await snap('gowalla-150k-inferno')
await clickBtn('NYC POI')
await clickBtn('Viridis')
await snap('poi-viridis')
await clickBtn('NYC taxi')
await clickBtn('10k')
await snap('taxi-10k-viridis')

await browser.close()
