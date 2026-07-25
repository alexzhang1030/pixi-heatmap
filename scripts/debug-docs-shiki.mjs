import puppeteer from 'puppeteer-core';

const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: 'new',
  args: ['--window-size=900,1200'],
});
const page = await browser.newPage();
await page.setViewport({ width: 900, height: 1200 });
page.on('pageerror', (err) => console.log('[pageerror]', err.stack ?? err.message));

await page.goto('http://localhost:3000/#usage', { waitUntil: 'networkidle0', timeout: 60000 });
await new Promise((r) => setTimeout(r, 1500));

// hover the first HeatmapLayer token in the minimal sample to open a popup
const token = await page.$('.twoslash-hover');
if (token) {
  await token.hover();
  await new Promise((r) => setTimeout(r, 800));
}
await page.screenshot({ path: 'scripts/docs-shiki-light.png' });

// dark mode
await page.evaluate(() => document.documentElement.classList.add('dark'));
await new Promise((r) => setTimeout(r, 400));
await page.screenshot({ path: 'scripts/docs-shiki-dark.png' });

await browser.close();
console.log('saved scripts/docs-shiki-{light,dark}.png');
