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
      heatmap.clear();
      const log = [];
      const t0 = performance.now();
      const orig = heatmap._intensity.stageRange.bind(heatmap._intensity);
      heatmap._intensity.stageRange = (source, start, count) => {
        log.push({
          t: Math.round(performance.now() - t0),
          count,
          x: Math.round(source[start * 3] * 10) / 10,
          y: Math.round(source[start * 3 + 1] * 10) / 10,
        });
        return orig(source, start, count);
      };

      let angle = 0;
      const w = heatmap._options.width;
      const h = heatmap._options.height;
      const tick = (ticker) => {
        angle += 0.035 * ticker.deltaTime;
        heatmap.addPoint({
          x: w * (0.5 + 0.35 * Math.cos(angle)),
          y: h * (0.5 + 0.35 * Math.sin(angle)),
          value: 1,
        });
        window.__angle = angle;
      };
      app.ticker.add(tick);

      setTimeout(() => {
        app.ticker.remove(tick);
        heatmap._intensity.stageRange = orig;
        resolve({ log, w, h });
      }, 2500);
    }),
);

// reconstruct: batches should walk the circle continuously
console.log(backend, 'batches:', out.log.length);
console.log(out.log.map((e) => `${e.t}ms n=${e.count} (${e.x},${e.y})`).join('\n'));

await browser.close();
