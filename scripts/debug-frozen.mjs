import puppeteer from 'puppeteer-core';
import { writeFileSync } from 'node:fs';

const URL = 'http://localhost:3000/';
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: 'new',
  args: ['--enable-unsafe-webgpu', '--window-size=1280,1000'],
});

const page = await browser.newPage();
await page.setViewport({ width: 1280, height: 1000 });
page.on('pageerror', (err) => console.log(`[pageerror] ${err.message}`));

await page.goto(URL, { waitUntil: 'networkidle0', timeout: 30000 });
await page.evaluate(() => {
  const el = [...document.querySelectorAll('h2')].find((n) => /playground/i.test(n.textContent ?? ''));
  (el ?? document.body).scrollIntoView();
});
await new Promise((r) => setTimeout(r, 3500));

async function setAggregation(on) {
  await page.evaluate((want) => {
    const label = [...document.querySelectorAll('label')].find((l) => /aggregation/i.test(l.textContent ?? ''));
    const input = label?.querySelector('input');
    if (input && input.checked !== want) input.click();
  }, on);
  await new Promise((r) => setTimeout(r, 4000));
}

async function setSlider(v) {
  await page.evaluate((val) => {
    const slider = document.querySelector('input[type=range]');
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(slider, val);
    slider.dispatchEvent(new Event('input', { bubbles: true }));
  }, v);
  await new Promise((r) => setTimeout(r, 5000));
}

// freeze zoom at 1 and capture a static frame
async function snapFrozen(path) {
  const dataUrl = await page.evaluate(async () => {
    const { app, heatmap } = window.__hm;
    app.ticker.stop();
    heatmap.setZoom(1);
    heatmap.update(app.renderer);
    // worker aggregation (if on) needs a roundtrip; pump updates until settled
    for (let i = 0; i < 30; i++) {
      await new Promise((r) => requestAnimationFrame(r));
      heatmap.update(app.renderer);
    }
    app.render();
    return app.renderer.extract.base64(app.stage);
  });
  writeFileSync(path, Buffer.from(dataUrl.split(',')[1], 'base64'));
  console.log('saved', path);
}

console.log('--- 22.4k frozen ---');
await setAggregation(true);
await snapFrozen('scripts/frozen-22k-agg-on.png');
await setAggregation(false);
await snapFrozen('scripts/frozen-22k-agg-off.png');

console.log('--- 100k frozen ---');
await setSlider(74);
await setAggregation(true);
await snapFrozen('scripts/frozen-100k-agg-on.png');
await setAggregation(false);
await snapFrozen('scripts/frozen-100k-agg-off.png');

await browser.close();
