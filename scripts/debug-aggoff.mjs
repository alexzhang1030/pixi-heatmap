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

const state = await page.evaluate(() => {
  const { heatmap } = window.__hm;
  return {
    aggregation: heatmap._options.aggregation,
    storeCount: heatmap._store.count,
    storeDirty: heatmap._store.dirty,
    colorizeMax: heatmap._colorize.max,
    shaderRadius: heatmap._intensity.radius,
    weightScale: heatmap._intensity.weightScale,
    fullSplatNeeded: heatmap._fullSplatNeeded,
    incremental: [heatmap._incrementalMin, heatmap._incrementalMax],
    numChunks: heatmap._intensity._chunks.length,
    chunk0Count: heatmap._intensity._chunks[0]?.mesh.geometry.instanceCount,
    chunk0Sample: heatmap._intensity._chunks[0]
      ? Array.from(heatmap._intensity._chunks[0].data.slice(0, 6))
      : null,
    stagingCount: heatmap._intensity._stagingMesh.geometry.instanceCount,
    stagingSample: Array.from(
      (heatmap._intensity._stagingBuffer.data).slice(0, 6),
    ),
  };
});
console.log(JSON.stringify(state, null, 2));

// force a full splat from chunk data and screenshot
const dataUrl = await page.evaluate(async () => {
  const { app, heatmap } = window.__hm;
  heatmap._fullSplatNeeded = true;
  heatmap.update(app.renderer);
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  return app.renderer.extract.base64(app.stage);
});
writeFileSync('scripts/cmp-agg-off-fullsplat.png', Buffer.from(dataUrl.split(',')[1], 'base64'));
console.log('saved scripts/cmp-agg-off-fullsplat.png');

await browser.close();
