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
await new Promise((r) => setTimeout(r, 1500));

const out = await page.evaluate(
  () =>
    new Promise((resolve) => {
      const { app, heatmap } = window.__hm;
      const t0 = performance.now();
      let splats = 0;
      let splatPoints = 0;
      const orig = heatmap._intensity.stageRange.bind(heatmap._intensity);
      heatmap._intensity.stageRange = (s, a, c) => {
        splats++;
        splatPoints += c;
        return orig(s, a, c);
      };
      const origRender = app.renderer.render.bind(app.renderer);
      const clears = [];
      app.renderer.render = (args) => {
        if (args && args.target && args.clear) clears.push(Math.round(performance.now() - t0));
        return origRender(args);
      };
      setTimeout(() => {
        heatmap._intensity.stageRange = orig;
        app.renderer.render = origRender;
        resolve({
          splats,
          splatPoints,
          clears,
          storeCount: heatmap._store.count,
          aggTailStart: heatmap._aggTailStart,
          fullSplatNeeded: heatmap._fullSplatNeeded,
          appendsSinceSync: heatmap._appendsSinceSync,
          incrementalMin: heatmap._incrementalMin,
          rtDirty: heatmap._rtDirty,
          maxIntensity: heatmap._maxIntensity,
          resolutionScale: heatmap._resolutionScale,
          hasRt: !!heatmap._rt,
          rtSize: heatmap._rt ? [heatmap._rt.source.width, heatmap._rt.source.height] : null,
          spriteVisible: heatmap._sprite.visible,
          spriteAlpha: heatmap._sprite.alpha,
          spriteBlend: heatmap._sprite.blendMode,
          spritePos: [heatmap._sprite.x, heatmap._sprite.y, heatmap._sprite.width, heatmap._sprite.height],
          layerPos: [heatmap.x, heatmap.y],
          tickerFps: Math.round(1000 / app.ticker.deltaMS),
        });
      }, 3000);
    }),
);

console.log(backend, query, JSON.stringify(out, null, 1));
await browser.close();
