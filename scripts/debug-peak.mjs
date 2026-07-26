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
  const radius = heatmap._intensity.radius;

  // exact kernel-weighted peak: for each point, sum w_j * K(dist/radius)
  // over neighbors found via a lookup grid (no co-location in the sum).
  const cell = radius; // lookup grid: cell = radius -> 3x3 covers support
  const grid = new Map();
  const key = (x, y) => `${x},${y}`;
  for (let i = 0; i < count; i++) {
    const cx = Math.floor(data[i * 3] / cell);
    const cy = Math.floor(data[i * 3 + 1] / cell);
    const k = key(cx, cy);
    if (!grid.has(k)) grid.set(k, []);
    grid.get(k).push(i);
  }
  const K = (t) => (t >= 1 ? 0 : (1 - t * t) ** 2);
  let truePeak = 0;
  for (let i = 0; i < count; i++) {
    const x = data[i * 3];
    const y = data[i * 3 + 1];
    const cx = Math.floor(x / cell);
    const cy = Math.floor(y / cell);
    let sum = 0;
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        const members = grid.get(key(cx + dx, cy + dy));
        if (!members) continue;
        for (const j of members) {
          const ddx = (data[j * 3] - x) / radius;
          const ddy = (data[j * 3 + 1] - y) / radius;
          const t = Math.hypot(ddx, ddy);
          sum += data[j * 3 + 2] * K(t);
        }
      }
    }
    if (sum > truePeak) truePeak = sum;
  }

  // grid estimate identical to the implementation (cell = radius/4, co-located)
  const h = radius / 4;
  const sums = new Map();
  for (let i = 0; i < count; i++) {
    const k = key(Math.floor(data[i * 3] / h), Math.floor(data[i * 3 + 1] / h));
    sums.set(k, (sums.get(k) ?? 0) + data[i * 3 + 2]);
  }
  let gridPeak = 0;
  for (const [k, v] of sums) {
    const [cx, cy] = k.split(',').map(Number);
    let total = 0;
    for (let dx = -4; dx <= 4; dx++) {
      for (let dy = -4; dy <= 4; dy++) {
        const t = Math.hypot(dx, dy) / 4;
        if (t >= 1) continue;
        const nv = sums.get(key(cx + dx, cy + dy));
        if (nv) total += nv * K(t);
      }
    }
    if (total > gridPeak) gridPeak = total;
  }

  return {
    count,
    radius,
    truePeak: Math.round(truePeak * 100) / 100,
    gridPeak: Math.round(gridPeak * 100) / 100,
    ratio: Math.round((gridPeak / truePeak) * 100) / 100,
    colorizeMax: Math.round(heatmap._colorize.max * 100) / 100,
  };
});
console.log(JSON.stringify(out, null, 2));

// second pass: aggregated peak comparison
const out2 = await page.evaluate(() => {
  const { heatmap } = window.__hm;
  const data = heatmap._store.data;
  const count = heatmap._store.count;
  const radius = heatmap._intensity.radius;
  const cellSize = radius / 4;

  // replicate aggregation (weighted centroid per cell)
  const cells = new Map();
  for (let i = 0; i < count; i++) {
    const k = `${Math.floor(data[i * 3] / cellSize)},${Math.floor(data[i * 3 + 1] / cellSize)}`;
    const c = cells.get(k) ?? { x: 0, y: 0, w: 0 };
    c.x += data[i * 3] * data[i * 3 + 2];
    c.y += data[i * 3 + 1] * data[i * 3 + 2];
    c.w += data[i * 3 + 2];
    cells.set(k, c);
  }
  const pts = [...cells.values()].map((c) => ({ x: c.x / c.w, y: c.y / c.w, w: c.w }));

  const cell = radius;
  const grid = new Map();
  const key = (x, y) => `${x},${y}`;
  pts.forEach((p, i) => {
    const k = key(Math.floor(p.x / cell), Math.floor(p.y / cell));
    if (!grid.has(k)) grid.set(k, []);
    grid.get(k).push(i);
  });
  const K = (t) => (t >= 1 ? 0 : (1 - t * t) ** 2);
  let truePeak = 0;
  for (const p of pts) {
    const cx = Math.floor(p.x / cell);
    const cy = Math.floor(p.y / cell);
    let sum = 0;
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
      const members = grid.get(key(cx + dx, cy + dy));
      if (!members) continue;
      for (const j of members) {
        const t = Math.hypot((pts[j].x - p.x) / radius, (pts[j].y - p.y) / radius);
        sum += pts[j].w * K(t);
      }
    }
    if (sum > truePeak) truePeak = sum;
  }
  return { aggCount: pts.length, aggTruePeak: Math.round(truePeak * 100) / 100 };
});
console.log(JSON.stringify(out2, null, 2));
