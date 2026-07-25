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

// sidebar-shaped points only, same shape as the clicks generator
const report = await page.evaluate(() => {
  const rw = window.__rw;
  const el = rw.app.canvas.parentElement;
  const w = el.clientWidth;
  const h = el.clientHeight;
  const pts = [];
  for (let i = 0; i < 20_000; i++) {
    pts.push({
      x: w * 0.11 + (Math.random() + Math.random() - 1) * 26,
      y: h * 0.5 + (Math.random() + Math.random() - 1) * h * 0.36,
      value: 0.8,
    });
  }
  // one reference peak blob with the same total-weight-per-area as CTA
  for (let i = 0; i < 8000; i++) {
    pts.push({
      x: w * 0.84 + (Math.random() + Math.random() - 1) * 42,
      y: h * 0.6 + (Math.random() + Math.random() - 1) * 18,
      value: 1,
    });
  }
  rw.heatmap.setPoints(pts);
  return { w, h, n: pts.length };
});
console.log(JSON.stringify(report));
await new Promise((r) => setTimeout(r, 3000));
const el = await page.$('#examples .relative');
await el.screenshot({ path: 'scripts/docs-rw-sidebar.png' });
await browser.close();
console.log('saved');
