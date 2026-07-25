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

const series = await page.evaluate(
  () =>
    new Promise((resolve) => {
      const { app, heatmap } = window.__hm;
      heatmap.clear();
      const w = heatmap._options.width;
      const h = heatmap._options.height;
      const px = w / 2;
      const py = h / 2;

      // build up for 1s: 1 point per frame at the same spot
      let building = true;
      const tick = () => {
        if (building) heatmap.addPoint({ x: px, y: py, value: 1 });
      };
      app.ticker.add(tick);

      const out = [];
      const sample = async () => {
        try {
          const dataUrl = await app.renderer.extract.base64(app.stage);
          const img = new Image();
          await new Promise((res, rej) => {
            img.onload = res;
            img.onerror = rej;
            img.src = dataUrl;
          });
          const c = document.createElement('canvas');
          c.width = img.width;
          c.height = img.height;
          const ctx = c.getContext('2d', { willReadFrequently: true });
          ctx.drawImage(img, 0, 0);
          const sx = img.width / w;
          const sy = img.height / h;
          const d = ctx.getImageData(Math.round(px * sx), Math.round(py * sy), 1, 1).data;
          out.push(d[3]);
        } catch {
          out.push(-1);
        }
      };

      setTimeout(async () => {
        building = false;
        // sample immediately, then every ~150ms for 1.8s
        for (let k = 0; k < 12; k++) {
          await sample();
          await new Promise((r) => setTimeout(r, 150));
        }
        app.ticker.remove(tick);
        resolve(out);
      }, 1000);
    }),
);

console.log(backend, 'center alpha after buildup, every ~150ms+extract:');
console.log(series.join(' '));

await browser.close();
