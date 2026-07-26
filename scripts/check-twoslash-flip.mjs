import { openDocsPage } from './lib/browser.mjs'

const { browser, page } = await openDocsPage()

// Find every code block that has twoslash hovers, then hover the identifier
// on the LAST hoverable line of each block and report popup placement.
const report = await page.evaluate(() => {
  const blocks = [...document.querySelectorAll('.code-block')].filter((b) =>
    b.querySelector('.twoslash-hover'),
  )
  return blocks.map((b, i) => {
    const hovers = [...b.querySelectorAll('.twoslash-hover')]
    const last = hovers[hovers.length - 1]
    const first = hovers[0]
    return {
      i,
      count: hovers.length,
      firstText: first.textContent,
      lastText: last.textContent,
      lastRect: last.getBoundingClientRect().toJSON(),
      firstRect: first.getBoundingClientRect().toJSON(),
      blockRect: b.getBoundingClientRect().toJSON(),
    }
  })
})
console.log('blocks:', JSON.stringify(report, null, 1))

async function hoverAndCheck(blockIndex, which /* 'first' | 'last' */) {
  const info = await page.evaluate(
    ({ blockIndex, which }) => {
      const blocks = [...document.querySelectorAll('.code-block')].filter((b) =>
        b.querySelector('.twoslash-hover'),
      )
      const b = blocks[blockIndex]
      const hovers = [...b.querySelectorAll('.twoslash-hover')]
      const el = which === 'last' ? hovers[hovers.length - 1] : hovers[0]
      el.scrollIntoView({ block: 'center', behavior: 'instant' })
      const r = el.getBoundingClientRect()
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 }
    },
    { blockIndex, which },
  )
  await page.mouse.move(info.x, info.y)
  await new Promise((r) => setTimeout(r, 150))
  return page.evaluate(
    ({ blockIndex, which }) => {
      const blocks = [...document.querySelectorAll('.code-block')].filter((b) =>
        b.querySelector('.twoslash-hover'),
      )
      const b = blocks[blockIndex]
      const hovers = [...b.querySelectorAll('.twoslash-hover')]
      const el = which === 'last' ? hovers[hovers.length - 1] : hovers[0]
      const popup = el.querySelector('.twoslash-popup-container')
      const pr = popup.getBoundingClientRect()
      const br = b.getBoundingClientRect()
      const hr = el.getBoundingClientRect()
      return {
        flipped: popup.classList.contains('twoslash-popup-above'),
        visible: getComputedStyle(popup).display !== 'none',
        popupBottom: Math.round(pr.bottom),
        popupTop: Math.round(pr.top),
        blockBottom: Math.round(br.bottom),
        blockTop: Math.round(br.top),
        hoverTop: Math.round(hr.top),
        hoverBottom: Math.round(hr.bottom),
        overflowBelow: Math.round(pr.bottom - br.bottom),
      }
    },
    { blockIndex, which },
  )
}

for (const b of report) {
  const last = await hoverAndCheck(b.i, 'last')
  const first = await hoverAndCheck(b.i, 'first')
  console.log(`block ${b.i} (last="${b.lastText}") LAST :`, JSON.stringify(last))
  console.log(`block ${b.i} (first="${b.firstText}") FIRST:`, JSON.stringify(first))
}

await browser.close()
