import { openDocsPage } from './lib/browser.mjs'

const { page, browser } = await openDocsPage()
const output = process.env.EARTH_ZOOM_SHOT ?? '/tmp/pixi-heatmap-earth-zoom.png'

try {
  await page.waitForFunction(() => window.__earth?.ingested > 0, { timeout: 60_000 })
  await page.evaluate(() => document.querySelector('#stress').scrollIntoView({ behavior: 'instant' }))
  await new Promise((resolve) => setTimeout(resolve, 1500))

  const initialScale = await page.evaluate(() => window.__earth.viewport.scale.x)
  const box = await page.$eval('#stress canvas', (canvas) => {
    const rect = canvas.getBoundingClientRect()
    return { x: rect.x, y: rect.y, width: rect.width, height: rect.height }
  })
  const cursor = {
    x: box.x + box.width * 0.55,
    y: box.y + box.height * 0.4,
  }

  await page.keyboard.down('Meta')
  for (let i = 0; i < 12; i++) {
    await page.mouse.move(cursor.x, cursor.y)
    await page.mouse.wheel({ deltaY: -120 })
    await new Promise((resolve) => setTimeout(resolve, 60))
  }
  await page.keyboard.up('Meta')
  await new Promise((resolve) => setTimeout(resolve, 1200))

  const result = await page.evaluate((startScale) => ({
    zoom: window.__earth.viewport.scale.x / startScale,
    layerScaleError: Math.abs(window.__earth.heatmap.zoom - window.__earth.viewport.scale.x),
  }), initialScale)
  const card = await page.$('#stress .overflow-hidden')
  await card.screenshot({ path: output })

  console.log(JSON.stringify({ ...result, screenshot: output }, null, 2))
  if (result.zoom < 8 || result.layerScaleError > 0.001) {
    throw new Error('Earth zoom verification fell outside its expected bounds')
  }
} finally {
  await browser.close()
}
