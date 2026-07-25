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
page.on('pageerror', (err) => console.log(`[pageerror] ${err.stack ?? err.message}\n---`));

await page.goto(URL, { waitUntil: 'networkidle0', timeout: 30000 });
await page.evaluate(() => {
  const el = [...document.querySelectorAll('h2')].find((n) => /playground/i.test(n.textContent ?? ''));
  (el ?? document.body).scrollIntoView();
});
await new Promise((r) => setTimeout(r, 3000));

// toggle aggregation OFF
await page.evaluate(() => {
  const label = [...document.querySelectorAll('label')].find((l) => /aggregation/i.test(l.textContent ?? ''));
  (label?.querySelector('input') ?? label)?.click();
});
await new Promise((r) => setTimeout(r, 3500));

// A: raw splat scene into rgba8 RT
const raw = await page.evaluate(async () => {
  const { app, heatmap } = window.__hm;
  const RT = heatmap._rt.constructor;
  const testRt = RT.create({ width: heatmap._rt.width, height: heatmap._rt.height });
  app.renderer.render({ container: heatmap._intensity.root, target: testRt, clear: true });
  const url = await app.renderer.extract.base64(testRt);
  // also count non-zero in pixels
  const px = app.renderer.extract.pixels(testRt);
  let nz = 0;
  for (let i = 0; i < px.pixels.length; i += 4) if (px.pixels[i] > 4) nz++;
  testRt.destroy(true);
  return { url, nz };
});
writeFileSync('scripts/cmp-aggoff-rawfield.png', Buffer.from(raw.url.split(',')[1], 'base64'));
console.log('raw field nonzero px:', raw.nz);

// B: forced full splat then IMMEDIATELY extract the float RT region via rgba8 copy of stage
const stage = await page.evaluate(async () => {
  const { app, heatmap } = window.__hm;
  heatmap._fullSplatNeeded = true;
  heatmap.update(app.renderer);
  return app.renderer.extract.base64(app.stage);
});
writeFileSync('scripts/cmp-aggoff-stage.png', Buffer.from(stage.split(',')[1], 'base64'));
console.log('saved scripts/cmp-aggoff-rawfield.png and cmp-aggoff-stage.png');

await browser.close();
