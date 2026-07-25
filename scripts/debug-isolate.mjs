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

  function measureRoot(layer) {
    const RT = layer._rt.constructor;
    const testRt = RT.create({ width: layer._rt.width, height: layer._rt.height });
    const saved = layer._intensity.weightScale;
    layer._intensity.weightScale = saved / 1000;
    app.renderer.render({ container: layer._intensity.root, target: testRt, clear: true });
    layer._intensity.weightScale = saved;
    const px = app.renderer.extract.pixels(testRt);
    let maxR = 0, nz = 0;
    for (let i = 0; i < px.pixels.length; i += 4) {
      if (px.pixels[i] > maxR) maxR = px.pixels[i];
      if (px.pixels[i] > 4) nz++;
    }
    testRt.destroy(true);
    return { maxR, nz, peak: Math.round(((maxR / 255) * 1000) * 100) / 100 };
  }

  // FIRST and ONLY new layer: aggregation off
  const layer = new Layer({ ...opts, aggregation: false, worker: false, resolution: 1 });
  app.stage.addChild(layer);
  layer.setPoints(base);
  for (let i = 0; i < 10; i++) layer.update(app.renderer);

  const res = {
    firstLayerAggOff: measureRoot(layer),
    numChunks: layer._intensity._chunks.length,
    blendMode: layer._intensity._chunks[0]?.mesh.blendMode,
    groupBlendMode: layer._intensity._chunks[0]?.mesh.groupBlendMode,
    stateBlendMode: layer._intensity._chunks[0]?.mesh.state.blendMode,
    stagingStateBlend: layer._intensity._stagingMesh.state.blendMode,
    stagingGroupBlend: layer._intensity._stagingMesh.groupBlendMode,
    // render the staging mesh directly as control
    stagingControl: (() => {
      const staged = layer._intensity.stageRange(d, 0, 512);
      const RT = layer._rt.constructor;
      const testRt = RT.create({ width: 64, height: 64 });
      app.renderer.render({ container: staged, target: testRt, clear: true });
      const px = app.renderer.extract.pixels(testRt);
      let nz = 0;
      for (let i = 0; i < px.pixels.length; i += 4) if (px.pixels[i] > 4) nz++;
      testRt.destroy(true);
      return { nz };
    })(),
  };
  return res;
});
console.log(JSON.stringify(out, null, 2));

await browser.close();
