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

for (const backend of ['webgl', 'webgpu']) {
  await clickButton('Static dataset');
  await clickButton(backend);
  await new Promise((r) => setTimeout(r, 2000));
  // disable adaptive resolution for this run: third checkbox
  await page.evaluate(() => {
    const box = [...document.querySelectorAll('input[type=checkbox]')][2];
    if (box && box.checked) box.click();
  });
  await clickButton('Mouse trail');
  await new Promise((r) => setTimeout(r, 1500));

  // In-page: drive the pointer, and after 2.5s warmup record per-frame
  // brightness of the stage via small extracts at ~8Hz for 2s.
  const series = await page.evaluate(
    () =>
      new Promise((resolve) => {
        const { app } = window.__hm;
        const canvas = document.querySelector('canvas');
        let angle = 0;
        const drive = setInterval(() => {
          const r = canvas.getBoundingClientRect();
          angle += 0.05;
          canvas.dispatchEvent(
            new PointerEvent('pointermove', {
              clientX: r.left + r.width * (0.5 + 0.3 * Math.cos(angle)),
              clientY: r.top + r.height * (0.5 + 0.3 * Math.sin(angle)),
              bubbles: true,
            }),
          );
        }, 8);

        const out = [];
        const t0 = performance.now();
        let sampling = false;

        const sample = async () => {
          if (!sampling) return;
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
            const d = ctx.getImageData(0, 0, c.width, c.height).data;
            let sum = 0;
            for (let i = 3; i < d.length; i += 4) sum += d[i];
            out.push({ t: Math.round(performance.now() - t0), b: sum / (d.length / 4) });
          } catch {
            /* skip */
          }
          if (performance.now() - t0 < 4500) setTimeout(sample, 60);
          else {
            clearInterval(drive);
            resolve(out);
          }
        };

        setTimeout(() => {
          sampling = true;
          sample();
        }, 2500);
      }),
  );

  const bs = series.map((s) => s.b);
  const min = Math.min(...bs);
  const max = Math.max(...bs);
  const mean = bs.reduce((a, b) => a + b, 0) / bs.length;
  console.log(`--- ${backend} --- n=${series.length} mean=${mean.toFixed(2)} swing=${(((max - min) / mean) * 100).toFixed(1)}%`);
  console.log(series.map((s) => `${s.t}:${s.b.toFixed(2)}`).join(' '));
}

await browser.close();
