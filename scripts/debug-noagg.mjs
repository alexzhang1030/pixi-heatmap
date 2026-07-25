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

const backend = process.argv[2] ?? 'webgl';

await clickButton('Static dataset');
await clickButton(backend);
await new Promise((r) => setTimeout(r, 2000));
// aggregation checkbox off (index 1)
await page.evaluate(() => {
  const box = [...document.querySelectorAll('input[type=checkbox]')][1];
  if (box && box.checked) box.click();
});
await clickButton('Mouse trail');
await new Promise((r) => setTimeout(r, 1500));

await page.evaluate(() => {
  const { app, heatmap } = window.__hm;
  heatmap._options.decay = 0;
  heatmap.setMaxIntensity(6);
  heatmap.clear();
  let angle = 0;
  const w = heatmap._options.width;
  const h = heatmap._options.height;
  window.__driveTick = (ticker) => {
    angle += 0.035 * ticker.deltaTime;
    heatmap.addPoint({
      x: w * (0.5 + 0.35 * Math.cos(angle)),
      y: h * (0.5 + 0.35 * Math.sin(angle)),
      value: 1,
    });
  };
  app.ticker.add(window.__driveTick);
});

await new Promise((r) => setTimeout(r, 4000));
await page.screenshot({ path: `scripts/persist-noagg-${backend}.png` });
console.log('saved', `scripts/persist-noagg-${backend}.png`);

await browser.close();
