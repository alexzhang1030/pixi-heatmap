import puppeteer from 'puppeteer-core';

const browser = await puppeteer.launch({
  executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  headless: 'new',
});
const page = await browser.newPage();
await page.setViewport({ width: 900, height: 900 });
await page.goto('http://localhost:3000/#usage', { waitUntil: 'networkidle0', timeout: 60000 });
await new Promise((r) => setTimeout(r, 1500));

const info = await page.evaluate(() => {
  return [...document.querySelectorAll('.code-block')].map((el, i) => {
    const pre = el.querySelector('pre');
    const popups = el.querySelectorAll('.twoslash-popup-container').length;
    const hoverers = el.querySelectorAll('.twoslash-hover').length;
    return {
      i,
      divH: el.offsetHeight,
      divScrollH: el.scrollHeight,
      preH: pre?.offsetHeight,
      preScrollH: pre?.scrollHeight,
      preChildren: pre ? [...pre.children].map((c) => `${c.tagName}.${c.className} h=${c.offsetHeight}`) : [],
      popups,
      hoverers,
    };
  });
});
console.log(JSON.stringify(info, null, 1).slice(0, 3000));

// is style-rich.css actually applied?
const styled = await page.evaluate(() => {
  const c = document.querySelector('.twoslash-popup-container');
  if (!c) return 'no popup container in DOM';
  const cs = getComputedStyle(c);
  return { position: cs.position, display: cs.display, background: cs.backgroundColor };
});
console.log('popup container style:', JSON.stringify(styled));

await browser.close();
