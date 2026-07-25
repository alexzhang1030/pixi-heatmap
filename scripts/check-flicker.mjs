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

async function brightness() {
  return page.evaluate(async () => {
    const { app } = window.__hm;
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
      return sum / (d.length / 4);
    } catch {
      return null;
    }
  });
}

for (const backend of ['webgl', 'webgpu']) {
  await clickButton('Static dataset');
  await clickButton(backend);
  await new Promise((r) => setTimeout(r, 2000));
  await clickButton('Mouse trail');
  await new Promise((r) => setTimeout(r, 1500));

  // In-page driver: dispatch pointermove at 120Hz on a circle, independent of
  // Node round-trips and extract stalls.
  await page.evaluate(() => {
    const canvas = document.querySelector('canvas');
    let angle = 0;
    window.__drive = setInterval(() => {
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
  });

  await new Promise((r) => setTimeout(r, 2500));

  const samples = [];
  for (let k = 0; k < 8; k++) {
    const b = await brightness();
    if (b !== null) samples.push(b);
    await new Promise((r) => setTimeout(r, 250));
  }

  await page.evaluate(() => clearInterval(window.__drive));

  const min = Math.min(...samples);
  const max = Math.max(...samples);
  const mean = samples.reduce((a, b) => a + b, 0) / samples.length;
  console.log(
    `${backend}: samples=[${samples.map((x) => x.toFixed(2)).join(', ')}] ` +
      `mean=${mean.toFixed(2)} swing=${(((max - min) / mean) * 100).toFixed(1)}%`,
  );

  await page.screenshot({ path: `scripts/flicker-${backend}-final.png` });
}

await browser.close();
