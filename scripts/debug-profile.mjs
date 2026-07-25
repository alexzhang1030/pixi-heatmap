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
await clickButton('Mono');
  await clickButton('Mouse trail');
await new Promise((r) => setTimeout(r, 1500));

const profile = await page.evaluate(
  () =>
    new Promise((resolve) => {
      const { app, heatmap } = window.__hm;
      heatmap.clear();
      let angle = 0;
      let lastAngle = 0;
      const w = heatmap._options.width;
      const h = heatmap._options.height;
      const tick = (ticker) => {
        angle += 0.035 * ticker.deltaTime;
        lastAngle = angle;
        heatmap.addPoint({
          x: w * (0.5 + 0.35 * Math.cos(angle)),
          y: h * (0.5 + 0.35 * Math.sin(angle)),
          value: 1,
        });
      };
      app.ticker.add(tick);

      setTimeout(async () => {
        app.ticker.remove(tick);
        // sample the displayed field along the ring: for angles from current
        // backwards 6 rad, read alpha at the ring position.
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
        // canvas CSS size vs extract size: scale factor
        const sx = img.width / w;
        const sy = img.height / h;
        const samples = [];
        for (let back = 0; back <= 6; back += 0.05) {
          const a = lastAngle - back;
          const x = Math.round(w * (0.5 + 0.35 * Math.cos(a)) * sx);
          const y = Math.round(h * (0.5 + 0.35 * Math.sin(a)) * sy);
          // max alpha in a 5x5 neighborhood (ring may be off by a px)
          let peak = 0;
          for (let dy = -2; dy <= 2; dy++) {
            for (let dx = -2; dx <= 2; dx++) {
              const d = ctx.getImageData(x + dx, y + dy, 1, 1).data;
              if (d[3] > peak) peak = d[3];
            }
          }
          samples.push({ back: Math.round(back * 100) / 100, a: peak });
        }
        resolve(samples);
      }, 3000);
    }),
);

console.log(`--- ${backend} --- (alpha vs radians behind cursor; 0.52 rad ≈ 0.25s at 120fps)`);
console.log(profile.map((s) => `${s.back}:${s.a}`).join(' '));

await browser.close();
