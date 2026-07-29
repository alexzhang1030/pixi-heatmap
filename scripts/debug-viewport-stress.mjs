import puppeteer from 'puppeteer-core';

const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const backend = process.argv[2] ?? 'webgl';

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: 'new',
  args: ['--enable-unsafe-webgpu', '--window-size=900,900'],
});
const page = await browser.newPage();
await page.setViewport({ width: 900, height: 900 });
page.on('pageerror', (err) => console.log('[pageerror]', err.message));
page.on('console', (m) => {
  if (m.type() === 'error' || m.type() === 'warn') console.log('[' + m.type() + ']', m.text().slice(0, 200));
});

await page.goto('http://localhost:3000/#interaction', { waitUntil: 'networkidle0', timeout: 60000 });
await new Promise((r) => setTimeout(r, 3000));

if (backend === 'webgpu') {
  const buttons = await page.$$('#interaction button');
  for (const b of buttons) {
    const label = await b.evaluate((el) => el.textContent?.trim().toLowerCase());
    if (label === 'webgpu') await b.click();
  }
  await new Promise((r) => setTimeout(r, 3000));
}

// helper: sample fps + update ms over a window while something happens
async function sample(label, action, waitMs = 2500) {
  await page.evaluate(() => {
    window.__probe = { frames: 0, updates: [], start: performance.now() };
    const { app } = window.__hm;
    const fn = () => {
      window.__probe.frames++;
    };
    app.ticker.add(fn);
    window.__probe.fn = fn;
  });
  await action();
  await new Promise((r) => setTimeout(r, waitMs));
  const out = await page.evaluate(() => {
    const { app } = window.__hm;
    app.ticker.remove(window.__probe.fn);
    const elapsed = (performance.now() - window.__probe.start) / 1000;
    return {
      fps: Math.round(window.__probe.frames / elapsed),
      zoom: window.__hm.viewport.scale.x,
      layerZoom: window.__hm.heatmap.zoom,
    };
  });
  console.log(label, JSON.stringify(out));
  return out;
}

// 1. continuous zoom animation (like wheel + decelerate)
await sample('zoom-in anim:', async () => {
  await page.evaluate(() => window.__hm.viewport.zoomPercent(2.5, true));
});

// 2. extreme zoom in
await sample('deep zoom-in:', async () => {
  await page.evaluate(() => window.__hm.viewport.zoomPercent(3, true));
});

// 3. zoom way out
await sample('zoom far out:', async () => {
  await page.evaluate(() => window.__hm.viewport.zoomPercent(-0.95, true));
});

// 4. pan while at moderate zoom
await sample('pan drag:', async () => {
  await page.evaluate(() => {
    const v = window.__hm.viewport;
    v.moveCenter(v.center.x + 600, v.center.y + 400);
  });
}, 1500);

// 5. rapid wheel events over the canvas (real user behavior, ctrl not needed for pixi-viewport default)
const host = await page.$('#interaction .relative');
const box = await host.boundingBox();
await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
await sample('wheel burst:', async () => {
  for (let i = 0; i < 30; i++) {
    await page.mouse.wheel({ deltaY: -120 });
    await new Promise((r) => setTimeout(r, 40));
  }
}, 3000);

await page.screenshot({ path: `scripts/docs-viewport-stress-${backend}.png` });
await browser.close();
console.log('done');
