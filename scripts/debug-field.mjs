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

async function saveDataUrl(dataUrl, path) {
  writeFileSync(path, Buffer.from(dataUrl.split(',')[1], 'base64'));
  console.log('saved', path);
}

// 1. Raw intensity field: re-render the splat scene into an rgba8 RT and extract.
const raw = await page.evaluate(async () => {
  const { app, heatmap } = window.__hm;
  const RT = heatmap._rt.constructor;
  const testRt = RT.create({ width: heatmap._rt.width, height: heatmap._rt.height });
  app.renderer.render({ container: heatmap._intensity.root, target: testRt, clear: true });
  const url = await app.renderer.extract.base64(testRt);
  testRt.destroy(true);
  return url;
});
await saveDataUrl(raw, 'scripts/shot-raw-field.png');

// 2. Display with uMax forced low (saturate everything above small threshold).
const saturated = await page.evaluate(async () => {
  const { app, heatmap } = window.__hm;
  const saved = heatmap._colorize.max;
  heatmap._colorize.max = saved / 30;
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  const url = await app.renderer.extract.base64(app.stage);
  heatmap._colorize.max = saved;
  return url;
});
await saveDataUrl(saturated, 'scripts/shot-saturated.png');

// 3. Aggregated point dump: positions/weights stats
const stats = await page.evaluate(() => {
  const { heatmap } = window.__hm;
  const data = heatmap._store.data;
  const count = heatmap._store.count;
  let maxW = 0;
  let minDx = 1e9;
  const weights = [];
  for (let i = 0; i < count; i++) {
    const w = data[i * 3 + 2];
    weights.push(w);
    if (w > maxW) maxW = w;
  }
  weights.sort((a, b) => b - a);
  return {
    count,
    maxW,
    top10: weights.slice(0, 10).map((w) => Math.round(w)),
    medianW: weights[Math.floor(count / 2)],
    colorizeMax: heatmap._colorize.max,
    storeSample: Array.from(data.slice(0, 9)),
  };
});
console.log(JSON.stringify(stats, null, 2));

await browser.close();
