import puppeteer from 'puppeteer-core';

const URL = 'http://localhost:3000/';
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: 'new',
  args: ['--enable-unsafe-webgpu', '--window-size=1280,1000'],
});
const page = await browser.newPage();
await page.setViewport({ width: 1280, height: 1000 });
page.on('pageerror', (err) => console.log('[pageerror]', err.stack ?? err.message));
page.on('console', (m) => console.log('[console]', m.text()));

await page.goto(URL, { waitUntil: 'networkidle0', timeout: 30000 });
await page.evaluate(() => {
  const el = [...document.querySelectorAll('h2')].find((n) => /playground/i.test(n.textContent ?? ''));
  (el ?? document.body).scrollIntoView();
});
await new Promise((r) => setTimeout(r, 3000));

async function clickButton(text) {
  await page.evaluate((t) => {
    [...document.querySelectorAll('button')].find(
      (x) => x.textContent.trim().toLowerCase() === t.toLowerCase(),
    )?.click();
  }, text);
}

const backend = process.argv[2] ?? 'webgl';

await clickButton('Static dataset');
await clickButton(backend);
await new Promise((r) => setTimeout(r, 2000));
await clickButton('Mouse trail');
await new Promise((r) => setTimeout(r, 1500));

// Drive points DIRECTLY through addPoint on a circle, one per ticker frame,
// in-page — no pointer events, no Node timing.
await page.evaluate(() => {
  const { app, heatmap } = window.__hm;
  heatmap.clear();
  let angle = 0;
  const w = heatmap._options.width;
  const h = heatmap._options.height;
  window.__driveTick = (ticker) => {
    angle += 0.035 * ticker.deltaTime;
    heatmap.addPoint({
      x: w * (0.5 + 0.35 * Math.cos(angle)),
      y: h * (0.5 + 0.35 * Math.sin(angle)),
      value: 1,
    });
  };
  app.ticker.add(window.__driveTick);
});

// ~3s ≈ 1.7 laps
await new Promise((r) => setTimeout(r, 3000));

// Dump the raw accumulation texture (what actually persisted in _rt)
const info = await page.evaluate(async () => {
  const { app, heatmap } = window.__hm;
  const dataUrl = await app.renderer.extract.base64(heatmap._sprite.texture);
  const img = document.createElement('img');
  img.src = dataUrl;
  img.style.cssText =
    'position:fixed;left:300px;top:110px;width:700px;z-index:9999;border:2px solid magenta;image-rendering:pixelated;background:#000';
  document.body.appendChild(img);
  await new Promise((res) => {
    img.onload = res;
  });
  return {
    rtSize: [heatmap._rt.source.width, heatmap._rt.source.height],
    layerSize: [heatmap._options.width, heatmap._options.height],
    storeCount: heatmap._store.count,
    decay: heatmap._options.decay,
    maxIntensity: heatmap._maxIntensity,
  };
});
console.log(JSON.stringify(info));

await new Promise((r) => setTimeout(r, 500));
await page.screenshot({ path: `scripts/rtdump-${backend}.png` });
console.log('saved', `scripts/rtdump-${backend}.png`);

await browser.close();
