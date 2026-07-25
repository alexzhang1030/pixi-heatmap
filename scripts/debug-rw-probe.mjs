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
await page.evaluate(() => {
  const rw = window.__rw;
  const el = rw.app.canvas.parentElement;
  const w = el.clientWidth;
  const h = el.clientHeight;
  const pts = [];
  for (let i = 1; i <= 8; i++) {
    const cx = (i / 9) * w;
    const cy = h / 2;
    for (let j = 0; j < 4000; j++) {
      pts.push({
        x: cx + (Math.random() + Math.random() - 1) * 20,
        y: cy + (Math.random() + Math.random() - 1) * 20,
        value: i / 8,
      });
    }
  }
  rw.heatmap.setPoints(pts);
});
await new Promise((r) => setTimeout(r, 1500));
const el = await page.$('#examples .relative');
await el.screenshot({ path: 'scripts/docs-rw-probe.png' });
await browser.close();
console.log('saved');
