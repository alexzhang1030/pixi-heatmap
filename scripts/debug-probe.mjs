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
  await clickButton('Mouse trail');
  await new Promise((r) => setTimeout(r, 1500));

  await page.evaluate(() => {
    const hm = window.__hm.heatmap;
    const t0 = performance.now();
    window.__splat = [];
    const orig = hm._intensity.stageRange.bind(hm._intensity);
    hm._intensity.stageRange = (source, start, count) => {
      window.__splat.push({ t: Math.round(performance.now() - t0), count });
      return orig(source, start, count);
    };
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

  await new Promise((r) => setTimeout(r, 4000));

  const out = await page.evaluate(() => {
    clearInterval(window.__drive);
    const s = window.__splat;
    // gap histogram between consecutive splat batches
    const gaps = {};
    let total = 0;
    for (let i = 1; i < s.length; i++) {
      const g = s[i].t - s[i - 1].t;
      const bucket = g <= 12 ? '<=12' : g <= 25 ? '13-25' : g <= 50 ? '26-50' : g <= 100 ? '51-100' : '>100';
      gaps[bucket] = (gaps[bucket] ?? 0) + 1;
    }
    for (const e of s) total += e.count;
    return { batches: s.length, totalPoints: total, gaps, sample: s.slice(0, 30) };
  });
  console.log(`--- ${backend} ---`);
  console.log('batches:', out.batches, 'totalPoints:', out.totalPoints, 'gap histogram:', JSON.stringify(out.gaps));
  console.log('first batches:', JSON.stringify(out.sample));
}

await browser.close();
