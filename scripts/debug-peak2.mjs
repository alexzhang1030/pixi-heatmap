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
page.on('pageerror', (err) => console.log(`[pageerror] ${err.message}`));

await page.goto(URL, { waitUntil: 'networkidle0', timeout: 30000 });
await page.evaluate(() => {
  const el = [...document.querySelectorAll('h2')].find((n) => /playground/i.test(n.textContent ?? ''));
  (el ?? document.body).scrollIntoView();
});
await new Promise((r) => setTimeout(r, 3500));

const out = await page.evaluate(() => {
  const { heatmap } = window.__hm;
  const data = heatmap._store.data;
  const count = heatmap._store.count;
  const radius = 35; // options radius (estimator/aggregation grids use this)
  const cellSize = radius / 4;
  const K = (t) => (t >= 1 ? 0 : (1 - t * t) ** 2);

  // aggregate (weighted centroids), replicating aggregatePoints
  const cells = new Map();
  for (let i = 0; i < count; i++) {
    const k = `${Math.floor(data[i * 3] / cellSize)},${Math.floor(data[i * 3 + 1] / cellSize)}`;
    const c = cells.get(k) ?? { x: 0, y: 0, w: 0 };
    c.x += data[i * 3] * data[i * 3 + 2];
    c.y += data[i * 3 + 1] * data[i * 3 + 2];
    c.w += data[i * 3 + 2];
    cells.set(k, c);
  }
  const agg = [...cells.values()].map((c) => ({ x: c.x / c.w, y: c.y / c.w, w: c.w }));

  // neighbor index over RAW points, lookup grid cell = radius
  const idx = new Map();
  const key = (x, y) => `${x},${y}`;
  for (let i = 0; i < count; i++) {
    const k = key(Math.floor(data[i * 3] / radius), Math.floor(data[i * 3 + 1] / radius));
    if (!idx.has(k)) idx.set(k, []);
    idx.get(k).push(i);
  }

  // evaluate the EXACT raw field and aggregated field at every aggregated
  // centroid position (the natural peak candidates for both)
  let rawPeak = 0;
  let aggPeak = 0;
  for (const p of agg) {
    const cx = Math.floor(p.x / radius);
    const cy = Math.floor(p.y / radius);
    let rawSum = 0;
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        const members = idx.get(key(cx + dx, cy + dy));
        if (!members) continue;
        for (const j of members) {
          const t = Math.hypot((data[j * 3] - p.x) / radius, (data[j * 3 + 1] - p.y) / radius);
          rawSum += data[j * 3 + 2] * K(t);
        }
      }
    }
    if (rawSum > rawPeak) rawPeak = rawSum;
  }
  // aggregated field: index aggregated points
  const aidx = new Map();
  agg.forEach((p, i) => {
    const k = key(Math.floor(p.x / radius), Math.floor(p.y / radius));
    if (!aidx.has(k)) aidx.set(k, []);
    aidx.get(k).push(i);
  });
  for (const p of agg) {
    const cx = Math.floor(p.x / radius);
    const cy = Math.floor(p.y / radius);
    let sum = 0;
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        const members = aidx.get(key(cx + dx, cy + dy));
        if (!members) continue;
        for (const j of members) {
          const t = Math.hypot((agg[j].x - p.x) / radius, (agg[j].y - p.y) / radius);
          sum += agg[j].w * K(t);
        }
      }
    }
    if (sum > aggPeak) aggPeak = sum;
  }

  return {
    count,
    aggCount: agg.length,
    rawPeakAtCentroids: Math.round(rawPeak * 100) / 100,
    aggPeakAtCentroids: Math.round(aggPeak * 100) / 100,
    ratio: Math.round((aggPeak / rawPeak) * 100) / 100,
    colorizeMax: Math.round(heatmap._colorize.max * 100) / 100,
  };
});
console.log(JSON.stringify(out, null, 2));

await browser.close();
