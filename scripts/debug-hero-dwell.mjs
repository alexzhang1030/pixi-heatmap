import puppeteer from 'puppeteer-core';

const browser = await puppeteer.launch({
  executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  headless: 'new',
});
const page = await browser.newPage();
await page.setViewport({ width: 900, height: 640 });
page.on('pageerror', (e) => console.log('[pageerror]', e.message));
await page.goto('http://localhost:3000/', { waitUntil: 'domcontentloaded', timeout: 60000 });

const hero = await page.$('section');
// burst-capture the dwell ramp: dwell starts ~4s after the demo mounts
for (let i = 0; i < 8; i++) {
  await new Promise((r) => setTimeout(r, 800));
  await hero.screenshot({ path: `scripts/docs-hero-ramp-${i}.png` });
}
await browser.close();
console.log('saved');
