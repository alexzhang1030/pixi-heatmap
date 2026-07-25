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

const result = await page.evaluate(async () => {
  const { app, heatmap } = window.__hm;
  app.ticker.stop();
  const Layer = heatmap.constructor;
  const d = heatmap._store.data;
  const n = heatmap._store.count;
  const base = [];
  for (let i = 0; i < n; i++) {
    base.push({ x: d[i * 3], y: d[i * 3 + 1], value: d[i * 3 + 2] });
  }
  const opts = heatmap._options;
  const w = opts.width;
  const h = opts.height;

  // seeded RNG (mulberry32) for the 100k dataset — same cluster distribution
  // as the playground's makeStaticPoints
  const rng = (seed) => () => {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const makePoints = (count, seed) => {
    const rand = rng(seed);
    const clusters = Array.from({ length: 6 }, () => ({
      cx: rand() * w, cy: rand() * h, spread: 40 + rand() * 120,
    }));
    const pts = [];
    for (let i = 0; i < count; i++) {
      const c = clusters[i % clusters.length];
      pts.push({
        x: c.cx + (rand() + rand() - 1) * c.spread,
        y: c.cy + (rand() + rand() - 1) * c.spread,
        value: 0.4 + rand() * 0.6,
      });
    }
    return pts;
  };

  heatmap.visible = false;

  async function shoot(points, aggregation, path) {
    const layer = new Layer({ ...opts, aggregation, worker: false, resolution: 1 });
    app.stage.addChild(layer);
    layer.setPoints(points);
    for (let i = 0; i < 10; i++) layer.update(app.renderer);
    app.render();
    const url = await app.renderer.extract.base64(app.stage);
    window.__shots[path] = url;
    const aggCount = layer._pendingResult?.count ?? null;
    layer.destroy({ children: true });
    return aggCount;
  }

  window.__shots = {};
  const out = {};
  out.agg22k = await shoot(base, true, 'a');
  await shoot(base, false, 'b');
  const big = makePoints(100000, 42);
  out.agg100k = await shoot(big, true, 'c');
  await shoot(big, false, 'd');
  return out;
});
console.log('aggregated counts:', JSON.stringify.result ?? JSON.stringify(result));

for (const [key, name] of [['a', 'same-22k-agg-on'], ['b', 'same-22k-agg-off'], ['c', 'same-100k-agg-on'], ['d', 'same-100k-agg-off']]) {
  const url = await page.evaluate((k) => window.__shots[k], key);
  writeFileSync(`scripts/${name}.png`, Buffer.from(url.split(',')[1], 'base64'));
  console.log(`saved scripts/${name}.png`);
}

await browser.close();
