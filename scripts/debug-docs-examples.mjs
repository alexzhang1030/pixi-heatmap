import puppeteer from 'puppeteer-core';

const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: 'new',
  args: ['--window-size=900,1250'],
});
const page = await browser.newPage();
await page.setViewport({ width: 900, height: 1250 });
page.on('pageerror', (err) => console.log('[pageerror]', err.message));

await page.goto('http://localhost:3000/', { waitUntil: 'networkidle0', timeout: 60000 });

// hero: scripted cursor dwells from t≈4.5s..7s of its cycle — wait for a hotspot
await new Promise((r) => setTimeout(r, 6500));
const hero = await page.$('section');
await hero.screenshot({ path: 'scripts/docs-hero-dwell.png' });

// real-world examples section
const examples = await page.$('#examples');
await examples.scrollIntoView();
await new Promise((r) => setTimeout(r, 1500));
await examples.screenshot({ path: 'scripts/docs-examples-earthquakes.png' });

// switch to clicks dataset (skeleton overlay)
const buttons = await page.$$('#examples button');
for (const b of buttons) {
  const label = await b.evaluate((el) => el.textContent?.trim());
  if (label === 'Page clicks') {
    await b.click();
    break;
  }
}
await new Promise((r) => setTimeout(r, 4000));
await examples.screenshot({ path: 'scripts/docs-examples-clicks.png' });

const errs = await page.evaluate(() => {
  const html = document.documentElement.innerHTML;
  return (html.match(/twoslash-error/g) ?? []).length;
});
console.log('twoslash-error count:', errs);

await browser.close();
console.log('saved hero/examples screenshots');
