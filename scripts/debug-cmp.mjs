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

async function snap(path) {
  const dataUrl = await page.evaluate(() => window.__hm.app.renderer.extract.base64(window.__hm.app.stage));
  writeFileSync(path, Buffer.from(dataUrl.split(',')[1], 'base64'));
  const stats = await page.evaluate(() => {
    const el = [...document.querySelectorAll('span')].find((s) => /fps/.test(s.textContent));
    return el?.parentElement?.textContent ?? '';
  });
  console.log(path, '|', stats);
}

async function setAggregation(on) {
  await page.evaluate((want) => {
    const label = [...document.querySelectorAll('label')].find((l) => /aggregation/i.test(l.textContent ?? ''));
    const input = label?.querySelector('input');
    if (input && input.checked !== want) input.click();
  }, on);
  await new Promise((r) => setTimeout(r, 4500));
}

async function setSlider(v) {
  await page.evaluate((val) => {
    const slider = document.querySelector('input[type=range]');
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(slider, val);
    slider.dispatchEvent(new Event('input', { bubbles: true }));
  }, v);
  await new Promise((r) => setTimeout(r, 6000));
}

console.log('--- 22.4k (default slider) ---');
await setAggregation(true);
await snap('scripts/cmp-22k-agg-on.png');
await setAggregation(false);
await snap('scripts/cmp-22k-agg-off.png');
await setAggregation(true);

console.log('--- ~100k (slider=74) ---');
await setSlider(74);
await setAggregation(true);
await snap('scripts/cmp-100k-agg-on.png');
await setAggregation(false);
await snap('scripts/cmp-100k-agg-off.png');

await browser.close();
