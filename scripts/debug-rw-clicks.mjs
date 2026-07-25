import puppeteer from 'puppeteer-core';

const browser = await puppeteer.launch({
  executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  headless: 'new',
});
const page = await browser.newPage();
await page.setViewport({ width: 900, height: 900 });
page.on('pageerror', (e) => console.log('[pageerror]', e.message));
await page.goto('http://localhost:3000/#examples', { waitUntil: 'networkidle0', timeout: 60000 });
await new Promise((r) => setTimeout(r, 2500));

const report = await page.evaluate(() => {
  function rng(seed) {
    let a = seed >>> 0;
    return () => {
      a |= 0;
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  const rw = window.__rw;
  const el = rw.app.canvas.parentElement;
  const w = el.clientWidth;
  const h = el.clientHeight;
  const rand = rng(5);
  const pts = [];
  const spread = (n, cx, cy, sx, sy, v) => {
    for (let i = 0; i < n; i++) {
      pts.push({
        x: cx + (rand() + rand() - 1) * sx,
        y: cy + (rand() + rand() - 1) * sy,
        value: v * (0.6 + rand() * 0.4),
      });
    }
  };
  spread(30000, w / 2, h * 0.09, w * 0.42, 9, 0.9);
  spread(20000, w * 0.11, h * 0.5, 26, h * 0.36, 0.8);
  spread(24000, w * 0.55, h * 0.32, w * 0.15, h * 0.11, 0.8);
  spread(8000, w * 0.42, h * 0.6, w * 0.12, 12, 0.7);
  spread(8000, w * 0.84, h * 0.6, 42, 18, 1);
  spread(10000, w * 0.5, h * 0.945, w * 0.3, 8, 0.6);
  rw.heatmap.setPoints(pts);
  return { w, h, n: pts.length };
});
console.log(JSON.stringify(report));
await new Promise((r) => setTimeout(r, 3000));
const el = await page.$('#examples .relative');
await el.screenshot({ path: 'scripts/docs-rw-clicks-repro.png' });
await browser.close();
console.log('saved');
