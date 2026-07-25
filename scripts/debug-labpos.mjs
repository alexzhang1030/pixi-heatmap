import puppeteer from 'puppeteer-core';

const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const backend = process.argv[2] ?? 'webgl';
const query = process.argv[3] ?? '';

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: 'new',
  args: ['--enable-unsafe-webgpu', '--window-size=780,500'],
});
const page = await browser.newPage();
await page.setViewport({ width: 780, height: 500 });
page.on('pageerror', (err) => console.log('[pageerror]', err.stack ?? err.message));

await page.goto(`http://localhost:8791/lab.html?backend=${backend}${query ? '&' + query : ''}`, {
  waitUntil: 'networkidle0',
  timeout: 30000,
});
await new Promise((r) => setTimeout(r, 1500));

const out = await page.evaluate(
  () =>
    new Promise((resolve) => {
      const { app, heatmap } = window.__hm;
      const t0 = performance.now();
      const log = [];
      const orig = heatmap._intensity.stageRange.bind(heatmap._intensity);
      heatmap._intensity.stageRange = (source, start, count) => {
        log.push({
          t: Math.round(performance.now() - t0),
          n: count,
          x: Math.round(source[start * 3]),
          y: Math.round(source[start * 3 + 1]),
        });
        return orig(source, start, count);
      };
      setTimeout(() => {
        heatmap._intensity.stageRange = orig;
        resolve(log);
      }, 1200);
    }),
);

console.log(backend, query, 'batches:', out.length);
console.log(out.map((e) => `${e.t}ms n=${e.n} (${e.x},${e.y})`).join(' '));
await browser.close();
