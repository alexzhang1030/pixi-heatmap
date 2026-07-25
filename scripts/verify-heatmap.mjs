import puppeteer from 'puppeteer-core';
import { writeFileSync } from 'node:fs';

const URL = 'http://localhost:3000/';
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: 'new',
  args: ['--enable-unsafe-webgpu', '--window-size=1280,1000'],
});

const page = await browser.newPage();
await page.setViewport({ width: 1280, height: 1000 });

const consoleErrors = [];
page.on('console', (msg) => {
  if (msg.type() === 'error' || msg.type() === 'warning') {
    consoleErrors.push(`[${msg.type()}] ${msg.text()}`);
  }
});
page.on('pageerror', (err) => consoleErrors.push(`[pageerror] ${err.stack ?? err.message}`));

await page.goto(URL, { waitUntil: 'networkidle0', timeout: 30000 });
await page.evaluate(() => {
  const el = [...document.querySelectorAll('h2')].find((n) => /playground/i.test(n.textContent ?? ''));
  (el ?? document.body).scrollIntoView();
});
await new Promise((r) => setTimeout(r, 1000));

async function measure(label, backend) {
  await page.evaluate((b) => {
    const target = [...document.querySelectorAll('button')].find(
      (x) => x.textContent.trim().toLowerCase() === b,
    );
    target?.click();
  }, backend);
  await new Promise((r) => setTimeout(r, 1500)); // re-init
  await new Promise((r) => setTimeout(r, 6000)); // warm up

  const result = await page.evaluate(async () => {
    const hm = window.__hm;
    if (!hm) return { error: '__hm hook missing' };
    const { app, heatmap } = hm;
    // Readback via extract.base64 → PNG data URL → HTMLImageElement → 2d
    // canvas. This works on both backends; extract.pixels is unreliable on
    // WebGPU in headless Chrome (drawImage of a WebGPU canvas yields zeros).
    const dataUrl = await app.renderer.extract.base64(app.stage);
    const img = new Image();
    await new Promise((resolve, reject) => {
      img.onload = resolve;
      img.onerror = () => reject(new Error('extract image decode failed'));
      img.src = dataUrl;
    });
    const canvas = document.createElement('canvas');
    canvas.width = img.naturalWidth;
    canvas.height = img.naturalHeight;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(img, 0, 0);
    const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    let colored = 0;
    let maxA = 0;
    for (let i = 0; i < data.length; i += 4) {
      if (data[i + 3] > 8) colored++;
      if (data[i + 3] > maxA) maxA = data[i + 3];
    }
    const stats = [...document.querySelectorAll('span')].find((s) => /fps/.test(s.textContent))
      ?.parentElement?.textContent;
    return {
      stats,
      totalPixels: data.length / 4,
      coloredPixels: colored,
      coloredPct: ((colored / (data.length / 4)) * 100).toFixed(2) + '%',
      maxAlpha: maxA,
      resolution: heatmap.currentResolution ?? null,
      dataUrl,
    };
  });
  const { dataUrl, ...report } = result;
  if (dataUrl) {
    const base64 = dataUrl.split(',')[1];
    writeFileSync(`scripts/proof-${backend}.png`, Buffer.from(base64, 'base64'));
    report.proof = `scripts/proof-${backend}.png`;
  }
  console.log(`=== ${label} ===`);
  console.log(JSON.stringify(report, null, 2));
}

await measure('webgl', 'webgl');
await measure('webgpu', 'webgpu');

console.log('\n=== console errors/warnings ===');
console.log(consoleErrors.length ? consoleErrors.slice(0, 20).join('\n---\n') : '(none)');

await browser.close();
