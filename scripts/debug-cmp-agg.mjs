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
  console.log('saved', path);
}

// list the playground controls so we can find the aggregation toggle
const controls = await page.evaluate(() =>
  [...document.querySelectorAll('label')].map((l) => l.textContent.trim()),
);
console.log('labels:', JSON.stringify(controls));

await snap('scripts/cmp-agg-on.png');

// toggle aggregation off by clicking its label/checkbox
await page.evaluate(() => {
  const label = [...document.querySelectorAll('label')].find((l) =>
    /aggregation/i.test(l.textContent ?? ''),
  );
  const input = label?.querySelector('input') ?? null;
  (input ?? label)?.click();
});
await new Promise((r) => setTimeout(r, 3500));
await snap('scripts/cmp-agg-off.png');

await browser.close();
