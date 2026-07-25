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
await clickButton('Mouse trail');
await new Promise((r) => setTimeout(r, 1500));

const out = await page.evaluate(
  () =>
    new Promise((resolve) => {
      const { app, heatmap } = window.__hm;
      let decays = 0;
      let ticks = 0;
      let splats = 0;
      const origDecay = heatmap._runDecay.bind(heatmap);
      heatmap._runDecay = (r) => {
        decays++;
        origDecay(r);
      };
      const origSplat = heatmap._intensity.stageRange.bind(heatmap._intensity);
      heatmap._intensity.stageRange = (s, a, c) => {
        splats++;
        return origSplat(s, a, c);
      };
      const counter = () => {
        ticks++;
      };
      app.ticker.add(counter);
      setTimeout(() => {
        app.ticker.remove(counter);
        resolve({ ticks, decays, splats, fps: ticks / 3 });
      }, 3000);
    }),
);

console.log(backend, JSON.stringify(out), 'decay/tick =', (out.decays / out.ticks).toFixed(2), 'splat/tick =', (out.splats / out.ticks).toFixed(2));

await browser.close();
