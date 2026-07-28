import { unlink } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

import puppeteer from 'puppeteer-core'

const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const OUTPUT = fileURLToPath(new URL('../brand/pixi-heatmap-promo.raw.mp4', import.meta.url))
const WIDTH = 1920
const HEIGHT = 1080

const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds))

await unlink(OUTPUT).catch(() => {})

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: 'new',
  args: [
    `--window-size=${WIDTH},${HEIGHT}`,
    '--autoplay-policy=no-user-gesture-required',
    '--hide-scrollbars',
  ],
})

const page = await browser.newPage()
await page.setViewport({ width: WIDTH, height: HEIGHT, deviceScaleFactor: 1 })
await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'dark' }])

const pageErrors = []
page.on('pageerror', (error) => pageErrors.push(error.message))

try {
  await page.goto('http://localhost:3000/', {
    waitUntil: 'domcontentloaded',
    timeout: 60_000,
  })

  await page.waitForFunction(
    () =>
      window.__earth?.viewport &&
      window.__hm?.viewport &&
      document.querySelector('#stress canvas') &&
      document.querySelector('#viewport canvas'),
    { timeout: 90_000, polling: 250 },
  )
  await page.evaluate(() => document.fonts.ready)

  await page.evaluate(async () => {
    document.documentElement.classList.add('dark')
    document.documentElement.style.colorScheme = 'dark'
    document.documentElement.style.background = '#05070b'
    document.body.style.margin = '0'
    document.body.style.overflow = 'hidden'
    document.body.style.background = '#05070b'

    const earthCanvas = document.querySelector('#stress canvas')
    const viewportCanvas = document.querySelector('#viewport canvas')
    const earthRoot = earthCanvas?.closest('.overflow-hidden.rounded-xl')
    const viewportRoot = viewportCanvas?.closest('.overflow-hidden.rounded-xl')
    if (!(earthRoot instanceof HTMLElement) || !(viewportRoot instanceof HTMLElement)) {
      throw new Error('Promo demo roots were not found')
    }

    const style = document.createElement('style')
    style.textContent = `
      #promo-stage {
        position: fixed;
        inset: 0;
        z-index: 2147483640;
        overflow: hidden;
        color: #f7f8fb;
        background:
          radial-gradient(900px 620px at 50% 45%, rgba(0, 125, 235, 0.16), transparent 68%),
          radial-gradient(800px 500px at 84% 18%, rgba(255, 168, 0, 0.08), transparent 72%),
          #05070b;
        font-family: Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      }
      #promo-stage::before {
        content: "";
        position: absolute;
        inset: 18px;
        z-index: 20;
        pointer-events: none;
        border: 1px solid rgba(255, 255, 255, 0.08);
        border-radius: 22px;
        box-shadow: inset 0 0 80px rgba(255, 255, 255, 0.015);
      }
      #promo-topbar {
        position: absolute;
        top: 42px;
        left: 64px;
        right: 64px;
        z-index: 30;
        display: flex;
        align-items: center;
        justify-content: space-between;
      }
      #promo-brand {
        display: flex;
        align-items: center;
        gap: 14px;
        font-size: 22px;
        font-weight: 680;
        letter-spacing: -0.03em;
      }
      #promo-brand img {
        width: 42px;
        height: 42px;
        border-radius: 10px;
        box-shadow: 0 10px 35px rgba(0, 117, 255, 0.24);
      }
      #promo-metric {
        border: 1px solid rgba(255, 255, 255, 0.14);
        border-radius: 999px;
        padding: 8px 13px;
        color: rgba(255, 255, 255, 0.58);
        background: rgba(8, 12, 20, 0.7);
        font: 600 12px/1 ui-monospace, SFMono-Regular, Menlo, monospace;
        letter-spacing: 0.09em;
        backdrop-filter: blur(16px);
      }
      #promo-caption {
        position: absolute;
        top: 98px;
        left: 64px;
        z-index: 30;
        transform-origin: left center;
      }
      #promo-headline {
        font-size: 42px;
        font-weight: 720;
        line-height: 1.05;
        letter-spacing: -0.045em;
      }
      #promo-subline {
        margin-top: 9px;
        color: rgba(255, 255, 255, 0.48);
        font: 500 15px/1.4 ui-monospace, SFMono-Regular, Menlo, monospace;
        letter-spacing: -0.015em;
      }
      #promo-demo {
        position: absolute;
        inset: 184px 64px 50px;
        z-index: 10;
        display: flex;
        align-items: center;
        justify-content: center;
      }
      #promo-demo > [data-promo-root] {
        width: 100%;
        max-width: none;
        box-shadow:
          0 32px 100px rgba(0, 0, 0, 0.5),
          0 0 0 1px rgba(255, 255, 255, 0.03);
      }
      [data-promo-canvas="earth"] {
        height: 650px !important;
      }
      [data-promo-canvas="viewport"] {
        height: 540px !important;
      }
      #promo-fade {
        position: absolute;
        inset: 0;
        z-index: 40;
        pointer-events: none;
        opacity: 0;
        background: #05070b;
      }
      #promo-end {
        position: absolute;
        inset: 0;
        z-index: 50;
        display: flex;
        align-items: center;
        justify-content: center;
        pointer-events: none;
        opacity: 0;
        background:
          radial-gradient(700px 500px at 50% 43%, rgba(0, 128, 255, 0.16), transparent 70%),
          #05070b;
      }
      #promo-end-card {
        display: flex;
        flex-direction: column;
        align-items: center;
        text-align: center;
      }
      #promo-end-card > img {
        width: 116px;
        height: 116px;
        border-radius: 26px;
        box-shadow: 0 28px 90px rgba(0, 117, 255, 0.32);
      }
      #promo-end-card h1 {
        margin: 26px 0 0;
        font-size: 74px;
        line-height: 1;
        font-weight: 760;
        letter-spacing: -0.06em;
      }
      #promo-end-card p {
        margin: 17px 0 0;
        color: rgba(255, 255, 255, 0.5);
        font-size: 21px;
        letter-spacing: -0.02em;
      }
      #promo-chips {
        display: flex;
        gap: 8px;
        margin-top: 24px;
      }
      #promo-chips span {
        border: 1px solid rgba(255, 255, 255, 0.12);
        border-radius: 999px;
        padding: 7px 11px;
        color: rgba(255, 255, 255, 0.56);
        background: rgba(255, 255, 255, 0.035);
        font: 600 11px/1 ui-monospace, SFMono-Regular, Menlo, monospace;
        letter-spacing: 0.04em;
        text-transform: uppercase;
      }
      #promo-install {
        margin-top: 35px;
        border: 1px solid rgba(255, 255, 255, 0.14);
        border-radius: 12px;
        padding: 13px 18px;
        color: #fff;
        background: rgba(255, 255, 255, 0.055);
        font: 500 17px/1 ui-monospace, SFMono-Regular, Menlo, monospace;
        box-shadow: 0 18px 60px rgba(0, 0, 0, 0.25);
      }
      #promo-url {
        margin-top: 18px;
        color: rgba(255, 255, 255, 0.38);
        font: 500 14px/1 ui-monospace, SFMono-Regular, Menlo, monospace;
      }
    `
    document.head.append(style)

    const stage = document.createElement('div')
    stage.id = 'promo-stage'
    stage.innerHTML = `
      <div id="promo-topbar">
        <div id="promo-brand"><img src="/icon.png" alt=""><span>pixi-heatmap</span></div>
        <div id="promo-metric">1B POINT STRESS TEST</div>
      </div>
      <div id="promo-caption">
        <div id="promo-headline">1B streamed points</div>
        <div id="promo-subline">1M ingested per frame · live weighted field</div>
      </div>
      <div id="promo-demo"></div>
      <div id="promo-fade"></div>
      <div id="promo-end">
        <div id="promo-end-card">
          <img src="/icon.png" alt="">
          <h1>pixi-heatmap</h1>
          <p>GPU heatmaps for PixiJS v8</p>
          <div id="promo-chips">
            <span>WebGL</span><span>WebGPU</span><span>Workers</span><span>TypeScript</span><span>2 draws @ 500k</span>
          </div>
          <div id="promo-install">npm i pixi-heatmap</div>
          <div id="promo-url">github.com/alexzhang1030/pixi-heatmap</div>
        </div>
      </div>
    `
    document.body.append(stage)

    earthRoot.dataset.promoRoot = 'earth'
    viewportRoot.dataset.promoRoot = 'viewport'
    earthCanvas.parentElement.dataset.promoCanvas = 'earth'
    viewportCanvas.parentElement.parentElement.dataset.promoCanvas = 'viewport'
    stage.querySelector('#promo-demo').append(earthRoot)

    window.__promo = {
      stage,
      earthRoot,
      viewportRoot,
      demo: stage.querySelector('#promo-demo'),
      caption: stage.querySelector('#promo-caption'),
      headline: stage.querySelector('#promo-headline'),
      subline: stage.querySelector('#promo-subline'),
      metric: stage.querySelector('#promo-metric'),
      fade: stage.querySelector('#promo-fade'),
      end: stage.querySelector('#promo-end'),
    }

    await new Promise((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(resolve)),
    )

    const earthHost = earthCanvas.parentElement
    const earthWidth = earthHost.clientWidth
    const earthHeight = earthHost.clientHeight
    const earthFit = Math.min(earthWidth / 2048, earthHeight / 1024)
    window.__earth.app.renderer.resize(earthWidth, earthHeight)
    window.__earth.viewport.resize(earthWidth, earthHeight, 2048, 1024)
    window.__earth.viewport.setZoom(earthFit)
    window.__earth.viewport.moveCenter(1024, 512)
    window.__earth.app.ticker.start()

    const zoomStat = [...earthRoot.querySelectorAll('span')].find((element) =>
      element.textContent.trim().startsWith('zoom'),
    )
    if (zoomStat instanceof HTMLElement) zoomStat.style.display = 'none'
  })

  await sleep(750)

  await page.evaluate(() => {
    window.__earth.reset()
    const button = [...window.__promo.earthRoot.querySelectorAll('button')].find((candidate) =>
      candidate.textContent.includes('1.0M/frame'),
    )
    button?.click()
  })

  await page.waitForFunction(() => window.__earth.ingested >= 720_000_000, {
    timeout: 30_000,
    polling: 100,
  })

  const recorder = await page.screencast({
    path: OUTPUT,
    format: 'mp4',
    fps: 60,
    overwrite: true,
  })

  await sleep(5_000)

  await page.evaluate(async () => {
    const promo = window.__promo
    const outgoing = promo.caption.animate(
      [
        { opacity: 1, transform: 'translateY(0) scale(1)' },
        { opacity: 0, transform: 'translateY(-8px) scale(0.985)' },
      ],
      { duration: 170, fill: 'forwards', easing: 'ease-in' },
    )
    await outgoing.finished
    promo.headline.textContent = 'Zoom 1× → 9×'
    promo.subline.textContent = 'screen-stable density · pan · zoom · rotate'
    promo.metric.textContent = 'TRANSFORM API'
    const incoming = promo.caption.animate(
      [
        { opacity: 0, transform: 'translateY(8px) scale(0.985)' },
        { opacity: 1, transform: 'translateY(0) scale(1)' },
      ],
      { duration: 220, fill: 'forwards', easing: 'ease-out' },
    )
    await incoming.finished
  })

  await page.evaluate(
    () =>
      new Promise((resolve) => {
        const viewport = window.__earth.viewport
        const canvas = window.__promo.earthRoot.querySelector('canvas')
        const host = canvas.parentElement
        const screenX = host.clientWidth / 2
        const screenY = host.clientHeight / 2
        const center = viewport.toWorld(screenX, screenY)
        const startScale = viewport.scale.x
        const startRotation = viewport.rotation
        const startPivotX = center.x
        const startPivotY = center.y
        const targetPivotX = 1_090
        const targetPivotY = 270
        const startedAt = performance.now()
        const duration = 3_200

        viewport.pivot.set(startPivotX, startPivotY)
        viewport.position.set(screenX, screenY)

        function frame(now) {
          const progress = Math.min(1, (now - startedAt) / duration)
          const eased = 1 - (1 - progress) ** 3
          const zoom = 1 + 8 * eased
          viewport.scale.set(startScale * zoom)
          viewport.rotation = startRotation + 0.17 * eased
          viewport.pivot.set(
            startPivotX + (targetPivotX - startPivotX) * eased,
            startPivotY + (targetPivotY - startPivotY) * eased,
          )
          if (progress < 1) requestAnimationFrame(frame)
          else resolve()
        }
        requestAnimationFrame(frame)
      }),
  )

  await page.evaluate(async () => {
    const promo = window.__promo
    await promo.fade.animate([{ opacity: 0 }, { opacity: 1 }], {
      duration: 330,
      fill: 'forwards',
      easing: 'ease-in-out',
    }).finished

    promo.demo.replaceChildren(promo.viewportRoot)
    promo.headline.textContent = '150k NYC pickups'
    promo.subline.textContent = 'one layer · live tiles · pan · zoom · rotate'
    promo.metric.textContent = 'PIXI-VIEWPORT'

    await new Promise((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(resolve)),
    )

    const canvas = promo.viewportRoot.querySelector('canvas')
    const canvasHost = canvas.parentElement
    const host = canvasHost.parentElement
    const viewport = window.__hm.viewport
    const screenWidth = host.clientWidth
    const screenHeight = host.clientHeight
    const center = viewport.toWorld(viewport.screenWidth / 2, viewport.screenHeight / 2)
    window.__hm.app.renderer.resize(screenWidth, screenHeight)
    viewport.resize(screenWidth, screenHeight)
    viewport.pivot.set(center.x, center.y)
    viewport.position.set(screenWidth / 2, screenHeight / 2)
    viewport.scale.set(viewport.scale.x * 1.35)
    viewport.emit('moved')
    window.__hm.app.ticker.start()
  })

  await sleep(650)

  await page.evaluate(async () => {
    await window.__promo.fade.animate([{ opacity: 1 }, { opacity: 0 }], {
      duration: 330,
      fill: 'forwards',
      easing: 'ease-in-out',
    }).finished
  })

  await page.evaluate(
    () =>
      new Promise((resolve) => {
        const viewport = window.__hm.viewport
        const screenX = viewport.screenWidth / 2
        const screenY = viewport.screenHeight / 2
        const center = viewport.toWorld(screenX, screenY)
        const startScale = viewport.scale.x
        const startRotation = viewport.rotation
        const startedAt = performance.now()
        const duration = 2_700

        viewport.pivot.set(center.x, center.y)
        viewport.position.set(screenX, screenY)

        function frame(now) {
          const progress = Math.min(1, (now - startedAt) / duration)
          const eased = 0.5 - Math.cos(progress * Math.PI) / 2
          viewport.scale.set(startScale * (1 + 0.8 * eased))
          viewport.rotation = startRotation + 0.26 * eased
          viewport.emit('moved')
          if (progress < 1) requestAnimationFrame(frame)
          else resolve()
        }
        requestAnimationFrame(frame)
      }),
  )

  await page.evaluate(async () => {
    await window.__promo.end.animate(
      [
        { opacity: 0, transform: 'scale(1.018)' },
        { opacity: 1, transform: 'scale(1)' },
      ],
      { duration: 520, fill: 'forwards', easing: 'cubic-bezier(.2,.8,.2,1)' },
    ).finished
  })
  await sleep(2_200)

  await recorder.stop()

  if (pageErrors.length > 0) {
    throw new Error(`Page errors during recording:\n${pageErrors.join('\n')}`)
  }

  console.log(OUTPUT)
} finally {
  await browser.close()
}
