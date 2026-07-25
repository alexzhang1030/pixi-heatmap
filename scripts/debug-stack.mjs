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
page.on('pageerror', (err) => console.log('[pageerror]', err.stack ?? err.message));

await page.goto(URL, { waitUntil: 'networkidle0', timeout: 30000 });
await page.evaluate(() => {
  const el = [...document.querySelectorAll('h2')].find((n) => /playground/i.test(n.textContent ?? ''));
  (el ?? document.body).scrollIntoView();
});
await new Promise((r) => setTimeout(r, 3000));

async function clickButton(text) {
  await page.evaluate((t) => {
    [...document.querySelectorAll('button')].find(
      (x) => x.textContent.trim().toLowerCase() === t.toLowerCase(),
    )?.click();
  }, text);
}

await clickButton('Static dataset');
await clickButton('webgl');
await new Promise((r) => setTimeout(r, 2500));
await clickButton('Mouse trail');
await new Promise((r) => setTimeout(r, 2000));

const box = await page.evaluate(() => {
  const canvas = document.querySelector('canvas');
  const r = canvas.getBoundingClientRect();
  return { x: r.left, y: r.top, w: r.width, h: r.height };
});

let angle = 0;
const t0 = Date.now();
while (Date.now() - t0 < 4000) {
  angle += 0.35;
  await page.mouse.move(box.x + box.w * (0.5 + 0.3 * Math.cos(angle)), box.y + box.h * (0.5 + 0.3 * Math.sin(angle)));
  await new Promise((r) => setTimeout(r, 90));
}

await browser.close();
console.log('done');
