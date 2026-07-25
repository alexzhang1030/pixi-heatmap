import puppeteer from 'puppeteer-core';

const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const backend = process.argv[2] ?? 'webgl';
const query = process.argv[3] ?? '';
const tag = process.argv[4] ?? `${backend}${query ? '-' + query.replace(/[&=]/g, '') : ''}`;

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: 'new',
  args: ['--enable-unsafe-webgpu', '--window-size=780,500'],
});
const page = await browser.newPage();
await page.setViewport({ width: 780, height: 500 });
page.on('pageerror', (err) => console.log('[pageerror]', err.stack ?? err.message));
page.on('console', (m) => console.log('[console]', m.text()));

await page.goto(`http://localhost:8791/lab.html?backend=${backend}${query ? '&' + query : ''}`, {
  waitUntil: 'networkidle0',
  timeout: 30000,
});
await new Promise((r) => setTimeout(r, Number(process.argv[5] ?? 3500)));
await page.screenshot({ path: `scripts/lab-${tag}.png` });
console.log('saved', `scripts/lab-${tag}.png`);

await browser.close();
