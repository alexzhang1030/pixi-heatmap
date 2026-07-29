import puppeteer from 'puppeteer-core';

const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const backend = process.argv[2] ?? 'webgl';

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: 'new',
  args: ['--enable-unsafe-webgpu', '--window-size=900,1400'],
});
const page = await browser.newPage();
await page.setViewport({ width: 900, height: 1400 });
page.on('pageerror', (err) => console.log('[pageerror]', err.stack ?? err.message));
page.on('console', (m) => console.log('[console]', m.text()));

await page.goto('http://localhost:3000/#interaction', { waitUntil: 'networkidle0', timeout: 60000 });
await new Promise((r) => setTimeout(r, 4000));

// switch backend if requested
if (backend === 'webgpu') {
  const buttons = await page.$$('button');
  for (const b of buttons) {
    const label = await b.evaluate((el) => el.textContent?.trim().toLowerCase());
    if (label === 'webgpu') {
      // the viewport demo's toggle is the second backend group on the page;
      // click all matching buttons so both demos switch
      await b.click();
    }
  }
  await new Promise((r) => setTimeout(r, 4000));
}

const before = await page.evaluate(() => {
  const hm = window.__hm;
  return hm ? { viewportZoom: hm.viewport.scale.x, layerZoom: hm.heatmap.zoom } : null;
});
console.log('before zoom-in:', JSON.stringify(before));

// simulate a wheel zoom-in over the canvas
await page.evaluate(() => {
  const { viewport } = window.__hm;
  viewport.zoomPercent(1.0, true); // +100% scale, animated
});
await new Promise((r) => setTimeout(r, 1500));

const after = await page.evaluate(() => {
  const hm = window.__hm;
  return hm ? { viewportZoom: hm.viewport.scale.x, layerZoom: hm.heatmap.zoom } : null;
});
console.log('after zoom-in:', JSON.stringify(after));

// zoom back out below 1x
await page.evaluate(() => {
  const { viewport } = window.__hm;
  viewport.zoomPercent(-0.6, true);
});
await new Promise((r) => setTimeout(r, 1500));

const out = await page.evaluate(() => {
  const hm = window.__hm;
  return hm ? { viewportZoom: hm.viewport.scale.x, layerZoom: hm.heatmap.zoom } : null;
});
console.log('after zoom-out:', JSON.stringify(out));

const section = await page.$('#interaction');
await section.screenshot({ path: `scripts/docs-viewport-${backend}.png` });
console.log('saved', `scripts/docs-viewport-${backend}.png`);

await browser.close();
