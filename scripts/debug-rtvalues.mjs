import puppeteer from 'puppeteer-core';

const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const backend = process.argv[2] ?? 'webgpu';
const query = process.argv[3] ?? 'decay=0&burst=60';

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: 'new',
  args: ['--enable-unsafe-webgpu', '--window-size=780,500'],
});
const page = await browser.newPage();
await page.setViewport({ width: 780, height: 500 });
page.on('pageerror', (err) => console.log('[pageerror]', err.stack ?? err.message));

await page.goto(`http://localhost:8791/lab.html?backend=${backend}&${query}`, {
  waitUntil: 'networkidle0',
  timeout: 30000,
});
await new Promise((r) => setTimeout(r, 3000));

const out = await page.evaluate(async () => {
  const { app, heatmap } = window.__hm;
  const rt = heatmap._rt;
  try {
    // extract.pixels handles render targets via texture
    const res = await app.renderer.extract.pixels(rt.source);
    const { width, height, pixels } = res;
    const stride = width * 4;
    // sample: arc center points — scan a horizontal line through the middle
    const row = Math.floor(height / 2);
    const samples = [];
    for (let x = 0; x < width; x += 40) {
      const i = row * stride + x * 4;
      samples.push([x, pixels[i], pixels[i + 1], pixels[i + 2], pixels[i + 3]]);
    }
    // find the brightest pixel overall
    let maxR = 0;
    let maxG = 0;
    for (let i = 0; i < pixels.length; i += 4) {
      if (pixels[i] > maxR) maxR = pixels[i];
      if (pixels[i + 1] > maxG) maxG = pixels[i + 1];
    }
    return { width, height, maxR, maxG, samples: samples.slice(0, 20) };
  } catch (e) {
    return { error: String(e) };
  }
});
console.log(backend, JSON.stringify(out, null, 1));
await browser.close();
