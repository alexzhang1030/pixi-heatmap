import puppeteer from 'puppeteer-core';

const browser = await puppeteer.launch({
  executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  headless: 'new',
});
const page = await browser.newPage();
await page.setViewport({ width: 900, height: 900 });
page.on('pageerror', (e) => console.log('[pageerror]', e.message));
await page.goto('http://localhost:3000/#interaction', { waitUntil: 'networkidle0', timeout: 60000 });
await new Promise((r) => setTimeout(r, 2500));

const seq = await page.evaluate(async () => {
  const out = [];
  const hm = window.__hm;
  const canvas = hm.app.canvas;
  const rect = canvas.getBoundingClientRect();
  const cx = rect.left + rect.width / 2;
  const cy = rect.top + rect.height / 2;
  for (let i = 0; i < 20; i++) {
    canvas.dispatchEvent(
      new WheelEvent('wheel', { deltaY: -120, clientX: cx, clientY: cy, bubbles: true, cancelable: true }),
    );
    await new Promise((r) => setTimeout(r, 50));
    out.push(Math.round(hm.viewport.scale.x * 1000) / 1000);
  }
  return out;
});
console.log('zoom seq:', JSON.stringify(seq));

// wheel out past fitWorld — then pan with left drag sequence via pointer events
await page.evaluate(async () => {
  const hm = window.__hm;
  const canvas = hm.app.canvas;
  const rect = canvas.getBoundingClientRect();
  for (let i = 0; i < 12; i++) {
    canvas.dispatchEvent(
      new WheelEvent('wheel', {
        deltaY: 240,
        clientX: rect.left + rect.width / 2,
        clientY: rect.top + rect.height / 2,
        bubbles: true,
        cancelable: true,
      }),
    );
    await new Promise((r) => setTimeout(r, 50));
  }
});
const zoomed = await page.evaluate(() => window.__hm.viewport.scale.x);
console.log('after wheel-out:', zoomed);

await new Promise((r) => setTimeout(r, 800));
await page.screenshot({ path: 'scripts/docs-viewport-wheel.png' });
await browser.close();
console.log('saved');
