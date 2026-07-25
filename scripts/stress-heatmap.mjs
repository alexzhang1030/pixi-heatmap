import puppeteer from 'puppeteer-core';
import fs from 'node:fs';

const URL = 'http://localhost:3000/';
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: 'new',
  args: ['--enable-unsafe-webgpu', '--window-size=1280,1000'],
});
const page = await browser.newPage();
await page.setViewport({ width: 1280, height: 1000 });
const errors = [];
page.on('pageerror', (err) => errors.push(err.message));

await page.goto(URL, { waitUntil: 'networkidle0', timeout: 30000 });
await page.evaluate(() => {
  const el = [...document.querySelectorAll('h2')].find((n) => /playground/i.test(n.textContent ?? ''));
  (el ?? document.body).scrollIntoView();
});
await new Promise((r) => setTimeout(r, 3000));

async function snap(name) {
  const dataUrl = await page.evaluate(async () => {
    const { app } = window.__hm;
    return app.renderer.extract.base64(app.stage);
  });
  fs.writeFileSync(name, Buffer.from(dataUrl.split(',')[1], 'base64'));
}

async function stats() {
  return page.evaluate(() => {
    const bar = [...document.querySelectorAll('span')].find((s) => /fps/.test(s.textContent));
    return bar?.parentElement?.textContent ?? '(no stats)';
  });
}

async function clickButton(text) {
  await page.evaluate((t) => {
    [...document.querySelectorAll('button')].find(
      (x) => x.textContent.trim().toLowerCase() === t.toLowerCase(),
    )?.click();
  }, text);
}

async function setSlider(index, value) {
  await page.evaluate(
    ({ index, value }) => {
      const sliders = [...document.querySelectorAll('input[type=range]')];
      const s = sliders[index];
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(s, value);
      s.dispatchEvent(new Event('input', { bubbles: true }));
    },
    { index, value },
  );
}

for (const backend of ['WEBGL', 'WEBGPU']) {
  await clickButton(backend);
  await new Promise((r) => setTimeout(r, 3000));

  // 500k points static
  await setSlider(0, 100);
  await new Promise((r) => setTimeout(r, 8000));
  console.log(`${backend} 500k static:`, await stats());
  await snap(`scripts/stress-${backend.toLowerCase()}-500k.png`);

  // mouse-trail mode (decay) — move pointer to add heat
  await clickButton('Mouse trail');
  await new Promise((r) => setTimeout(r, 2500));
  await page.mouse.move(400, 300);
  await page.mouse.move(700, 350, { steps: 30 });
  await new Promise((r) => setTimeout(r, 3000));
  console.log(`${backend} trail:`, await stats());
  await snap(`scripts/stress-${backend.toLowerCase()}-trail.png`);

  // back to static, mid count for next backend
  await clickButton('Static dataset');
  await new Promise((r) => setTimeout(r, 1500));
}

console.log('pageerrors:', errors.length ? errors.join(' | ') : '(none)');
await browser.close();
