// Probe backend capabilities: WebGL EXT_color_buffer_float / EXT_float_blend,
// WebGPU adapter + pixi device features (float32-blending?).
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
await new Promise((r) => setTimeout(r, 1000));

// Raw WebGL2 probe (independent of pixi)
const gl = await page.evaluate(() => {
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('webgl2');
  if (!ctx) return { webgl2: false };
  return {
    webgl2: true,
    colorBufferFloat: !!ctx.getExtension('EXT_color_buffer_float'),
    floatBlend: !!ctx.getExtension('EXT_float_blend'),
    colorBufferHalfFloat: !!ctx.getExtension('EXT_color_buffer_half_float'),
    renderer: ctx.getParameter(ctx.RENDERER),
  };
});
console.log('webgl:', JSON.stringify(gl));

// Raw WebGPU adapter features
const gpu = await page.evaluate(async () => {
  if (!navigator.gpu) return { webgpu: false };
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) return { webgpu: false };
  return { webgpu: true, features: [...adapter.features] };
});
console.log('webgpu adapter:', JSON.stringify(gpu));

// What features does the pixi-created device actually have? (webgpu backend)
await page.evaluate(() => {
  const target = [...document.querySelectorAll('button')].find(
    (x) => x.textContent.trim().toLowerCase() === 'webgpu',
  );
  target?.click();
});
await new Promise((r) => setTimeout(r, 4000));
const pixiDevice = await page.evaluate(() => {
  const hm = window.__hm;
  if (!hm) return { error: 'no __hm' };
  const renderer = hm.app.renderer;
  const device = renderer.gpu?.device;
  return {
    type: renderer.type,
    deviceFeatures: device ? [...device.features] : null,
  };
});
console.log('pixi webgpu device:', JSON.stringify(pixiDevice));

await browser.close();
