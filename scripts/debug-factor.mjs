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
await new Promise((r) => setTimeout(r, 3000));

async function clickButton(text) {
  await page.evaluate((t) => {
    [...document.querySelectorAll('button')].find(
      (x) => x.textContent.trim().toLowerCase() === t.toLowerCase(),
    )?.click();
  }, text);
}

await clickButton('Static dataset');
await clickButton('webgl');
await new Promise((r) => setTimeout(r, 2000));
await clickButton('Mouse trail');
await new Promise((r) => setTimeout(r, 1500));

const out = await page.evaluate(() => {
  const hm = window.__hm.heatmap;
  return {
    decayOption: hm._options.decay,
    instanceData: hm._decayPass ? Array.from(hm._decayPass._instanceBuffer.data) : null,
    weightScaleUniform: hm._decayPass ? hm._decayPass._uniforms.uniforms.uWeightScale : null,
    intensityWeightScale: hm._intensity._uniforms?.uniforms?.uWeightScale,
    maxIntensity: hm._maxIntensity,
  };
});
console.log(JSON.stringify(out, null, 1));

await browser.close();
