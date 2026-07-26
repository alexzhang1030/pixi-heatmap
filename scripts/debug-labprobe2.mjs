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
await new Promise((r) => setTimeout(r, 2500));

const out = await page.evaluate(() => {
  const { heatmap } = window.__hm;
  return {
    format: heatmap._format,
    weightScale: heatmap._intensity.weightScale,
    radius: heatmap._intensity.radius,
    colorizeMax: heatmap._colorize.max,
    maxIntensity: heatmap._maxIntensity,
    resolutionScale: heatmap._resolutionScale,
    rtSourceFormat: heatmap._rt?.source?.format,
    rtSize: heatmap._rt ? [heatmap._rt.source.width, heatmap._rt.source.height] : null,
    pixelSize: [heatmap._rt?.source?.pixelWidth, heatmap._rt?.source?.pixelHeight],
  };
});
console.log(backend, query, JSON.stringify(out, null, 1));
await browser.close();
