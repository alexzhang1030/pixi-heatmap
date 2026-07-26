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
page.on('pageerror', (err) => console.log(`[pageerror] ${err.message}`));

await page.goto(URL, { waitUntil: 'networkidle0', timeout: 30000 });
await page.evaluate(() => {
  const el = [...document.querySelectorAll('h2')].find((n) => /playground/i.test(n.textContent ?? ''));
  (el ?? document.body).scrollIntoView();
});
await new Promise((r) => setTimeout(r, 3500));

const out = await page.evaluate(async () => {
  const { app, heatmap } = window.__hm;
  app.ticker.stop();
  const Layer = heatmap.constructor;
  const d = heatmap._store.data;
  const n = heatmap._store.count;
  const base = [];
  for (let i = 0; i < n; i++) base.push({ x: d[i * 3], y: d[i * 3 + 1], value: d[i * 3 + 2] });
  const opts = heatmap._options;
  heatmap.visible = false;

  async function probe(points, aggregation) {
    const layer = new Layer({ ...opts, aggregation, worker: false, resolution: 1 });
    app.stage.addChild(layer);
    layer.setPoints(points);
    for (let i = 0; i < 10; i++) layer.update(app.renderer);
    // measure actual accumulated peak: render intensity root into rgba8 (clamps
    // at 1, so also report the fraction clipped) — instead read the float RT's
    // red max via a downsampled splat render into rgba8 with tiny weightScale:
    const savedScale = layer._intensity.weightScale;
    layer._intensity.weightScale = savedScale / 1000;
    const RT = layer._rt.constructor;
    const testRt = RT.create({ width: layer._rt.width, height: layer._rt.height });
    app.renderer.render({ container: layer._intensity.root, target: testRt, clear: true });
    layer._intensity.weightScale = savedScale;
    const px = app.renderer.extract.pixels(testRt);
    let maxR = 0;
    for (let i = 0; i < px.pixels.length; i += 4) if (px.pixels[i] > maxR) maxR = px.pixels[i];
    testRt.destroy(true);
    const chunks = layer._intensity._chunks;
    const result = {
      numChunks: chunks.length,
      chunk0: chunks[0] ? {
        renderable: chunks[0].mesh.renderable,
        instanceCount: chunks[0].mesh.geometry.instanceCount,
        sample: Array.from(chunks[0].data.slice(0, 6)),
      } : null,
      rootChildren: layer._intensity.root.children.length,
      rootRenderable: layer._intensity.root.renderable,
      colorizeMax: Math.round(layer._colorize.max * 100) / 100,
      aggCount: layer._aggOut ? layer._pendingResult?.count : null,
      measuredPeak: Math.round(((maxR / 255) * 1000 * layer._intensity.weightScale) * 100) / 100,
      weightScale: layer._intensity.weightScale,
    };
    layer.destroy({ children: true });
    return result;
  }

  return {
    aggOn: await probe(base, true),
    aggOff: await probe(base, false),
  };
});
console.log(JSON.stringify(out, null, 2));

await browser.close();
