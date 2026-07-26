import { openDocsPage } from './lib/browser.mjs'

const { browser, page } = await openDocsPage()

// Block 2 = "Dynamic updates" — frame the block, then hover its last identifier.
const pos = await page.evaluate(() => {
  const blocks = [...document.querySelectorAll('.code-block')].filter((b) =>
    b.querySelector('.twoslash-hover'),
  )
  const b = blocks[2]
  window.scrollTo({ top: b.getBoundingClientRect().top + window.scrollY - 60, behavior: 'instant' })
  const hovers = [...b.querySelectorAll('.twoslash-hover')]
  const el = hovers[hovers.length - 1]
  const r = el.getBoundingClientRect()
  return { x: r.x + r.width / 2, y: r.y + r.height / 2 }
})
await page.mouse.move(pos.x, pos.y)
await new Promise((r) => setTimeout(r, 500))
await page.screenshot({ path: 'scripts/twoslash-flip-check.png' })
console.log('saved scripts/twoslash-flip-check.png')
await browser.close()
