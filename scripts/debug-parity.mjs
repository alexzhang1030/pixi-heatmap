// Fair aggregation on/off comparison: same seeded dataset, same app, manual
// layers driven exactly like the playground drives its layer (ticker ->
// layer.update(renderer)). Dumps filterMax, raw RT peak (weightScale/1000
// trick), update() timing, and colorized screenshots for both paths.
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
  if (msg.type() === 'error') consoleErrors.push(msg.text());
});
page.on('pageerror', (err) => consoleErrors.push(`[pageerror] ${err.stack ?? err.message}`));

async function decodeStats(dataUrl) {
  return page.evaluate(async (url) => {
    const img = new Image();
    await new Promise((resolve, reject) => {
      img.onload = resolve;
      img.onerror = () => reject(new Error('decode failed'));
      img.src = url;
    });
    const canvas = document.createElement('canvas');
    canvas.width = img.naturalWidth;
    canvas.height = img.naturalHeight;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(img, 0, 0);
    const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    let colored = 0;
    let sumR = 0;
    let sumG = 0;
    let sumB = 0;
    let maxR = 0;
    let maxG = 0;
    for (let i = 0; i < data.length; i += 4) {
      if (data[i + 3] > 8) {
        colored++;
        sumR += data[i];
        sumG += data[i + 1];
        sumB += data[i + 2];
        if (data[i] > maxR) maxR = data[i];
        if (data[i + 1] > maxG) maxG = data[i + 1];
      }
    }
    return {
      coloredPct: ((colored / (data.length / 4)) * 100).toFixed(2),
      meanR: colored ? +(sumR / colored).toFixed(1) : 0,
      meanG: colored ? +(sumG / colored).toFixed(1) : 0,
      meanB: colored ? +(sumB / colored).toFixed(1) : 0,
      maxR,
      maxG,
    };
  }, dataUrl);
}

async function runPass(backend, count, aggregation) {
  const result = await page.evaluate(
    async ({ count, aggregation }) => {
      const hm = window.__hm;
      if (!hm) return { error: '__hm hook missing' };
      const { app, heatmap } = hm;
      heatmap.visible = false;

      function mulberry32(seed) {
        let a = seed >>> 0;
        return () => {
          a |= 0;
          a = (a + 0x6d2b79f5) | 0;
          let t = Math.imul(a ^ (a >>> 15), 1 | a);
          t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
          return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
        };
      }

      const w = app.screen.width;
      const h = app.screen.height;
      const rng = mulberry32(1234);
      const clusters = [];
      for (let i = 0; i < 7; i++) {
        clusters.push({ cx: rng() * w, cy: rng() * h, spread: 40 + rng() * 120 });
      }
      const points = new Array(count);
      for (let i = 0; i < count; i++) {
        const c = clusters[i % clusters.length];
        points[i] = {
          x: c.cx + (rng() + rng() - 1) * c.spread,
          y: c.cy + (rng() + rng() - 1) * c.spread,
          value: 0.4 + rng() * 0.6,
        };
      }

      const C = heatmap.constructor;
      const base = heatmap._options;
      const layer = new C({
        width: base.width,
        height: base.height,
        radius: base.radius,
        gradient: base.gradient,
        maxIntensity: 'auto',
        resolution: 1,
        worker: false,
        decay: 0,
        aggregation,
      });
      app.stage.addChild(layer);
      layer.setPoints(points);

      // Drive exactly like the playground: one update per ticker frame.
      const FRAMES = 40;
      let frames = 0;
      let msTotal = 0;
      let msCounted = 0;
      await new Promise((resolve) => {
        const tick = () => {
          const start = performance.now();
          layer.update(app.renderer);
          const ms = performance.now() - start;
          if (frames >= 5) {
            msTotal += ms;
            msCounted++;
          }
          if (++frames >= FRAMES) {
            app.ticker.remove(tick);
            resolve();
          }
        };
        app.ticker.add(tick);
      });

      const format = layer._format;
      const maxIntensity = layer._maxIntensity;

      // Raw RT peak: shrink weights 1000x so the field fits in 8-bit readback.
      const savedScale = layer._intensity.weightScale;
      layer._intensity.weightScale = 1 / 1000;
      layer._fullSplatNeeded = true;
      layer.update(app.renderer);
      const SpriteC = layer._sprite.constructor;
      const rawSprite = new SpriteC(layer._rt);
      rawSprite.width = app.screen.width;
      rawSprite.height = app.screen.height;
      layer.visible = false;
      app.stage.addChild(rawSprite);
      app.render();
      const rtDataUrl = await app.renderer.extract.base64(app.stage);
      app.stage.removeChild(rawSprite);
      rawSprite.destroy();
      layer.visible = true;

      // Restore and take the colorized screenshot.
      layer._intensity.weightScale = savedScale;
      layer._fullSplatNeeded = true;
      layer.update(app.renderer);
      app.render();
      const shotDataUrl = await app.renderer.extract.base64(app.stage);

      layer.destroy();
      heatmap.visible = true;

      return {
        format,
        maxIntensity: +maxIntensity.toFixed(2),
        updateMs: +(msTotal / Math.max(1, msCounted)).toFixed(3),
        rtDataUrl,
        shotDataUrl,
      };
    },
    { count, aggregation },
  );

  if (result.error) return result;

  const rtStats = await decodeStats(result.rtDataUrl);
  const shotStats = await decodeStats(result.shotDataUrl);
  const tag = `${backend}-${Math.round(count / 1000)}k-agg${aggregation ? 'on' : 'off'}`;
  writeFileSync(`scripts/parity-${tag}.png`, Buffer.from(result.shotDataUrl.split(',')[1], 'base64'));

  return {
    tag,
    format: result.format,
    maxIntensity: result.maxIntensity,
    updateMs: result.updateMs,
    rtPeakR: +(rtStats.maxR * (1000 / 255)).toFixed(1),
    rtPeakG: +(rtStats.maxG * (1000 / 255)).toFixed(1),
    shot: shotStats,
  };
}

for (const backend of ['webgl', 'webgpu']) {
  await page.goto(URL, { waitUntil: 'networkidle0', timeout: 30000 });
  await page.evaluate(() => {
    const el = [...document.querySelectorAll('h2')].find((n) => /playground/i.test(n.textContent ?? ''));
    (el ?? document.body).scrollIntoView();
  });
  await new Promise((r) => setTimeout(r, 1000));
  await page.evaluate((b) => {
    const target = [...document.querySelectorAll('button')].find(
      (x) => x.textContent.trim().toLowerCase() === b,
    );
    target?.click();
  }, backend);
  await new Promise((r) => setTimeout(r, 4000));

  for (const count of [22400, 100000]) {
    for (const aggregation of [true, false]) {
      const report = await runPass(backend, count, aggregation);
      console.log(JSON.stringify(report));
    }
  }
}

console.log('console errors:', consoleErrors.length ? consoleErrors.slice(0, 10) : '(none)');
await browser.close();
