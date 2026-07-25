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

// dump aggregated output + control states
const dump = await page.evaluate(() => {
  const { heatmap } = window.__hm;
  const out = heatmap._aggOut;
  const count = heatmap._pendingResult?.count ?? null;
  // what was actually uploaded to chunk buffers? read chunk 0 and 1 data
  const chunks = heatmap._intensity._chunks;
  const c0 = chunks[0] ? Array.from(chunks[0].data.slice(0, 9)) : null;
  const c1 = chunks[1] ? Array.from(chunks[1].data.slice(0, 9)) : null;
  const controls = [...document.querySelectorAll('input[type=checkbox], button')]
    .map((el) => el.textContent?.trim() || el.getAttribute('aria-label') || el.id || el.name)
    .filter(Boolean);
  return {
    pendingCount: count,
    aggSample: out ? Array.from(out.slice(0, 12)) : null,
    chunk0: c0,
    chunk1: c1,
    numChunks: chunks.length,
    instanceCounts: chunks.slice(0, 4).map((c) => c.mesh.geometry.instanceCount),
    controls,
  };
});
console.log(JSON.stringify(dump, null, 2));
