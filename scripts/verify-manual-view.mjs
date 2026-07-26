import { openDocsPage } from './lib/browser.mjs';

const { browser, page } = await openDocsPage();
await page.waitForFunction(() => window.__playground?.heatmap, { timeout: 60_000 });

const result = await page.evaluate(() => {
  const { heatmap } = window.__playground;
  const anchor = { x: 360, y: 180 };

  heatmap.updateLocalTransform();
  const before = heatmap.localTransform.applyInverse(anchor);
  heatmap.zoomBy(1.4, anchor.x, anchor.y);
  heatmap.rotateBy(Math.PI / 8, anchor.x, anchor.y);
  heatmap.setOpacity(0.4);
  heatmap.updateLocalTransform();
  const after = heatmap.localTransform.applyInverse(anchor);

  return {
    anchorError: Math.hypot(after.x - before.x, after.y - before.y),
    alpha: heatmap.alpha,
    scale: heatmap.scale.x,
    rotation: heatmap.rotation,
  };
});

if (result.anchorError > 1e-5 || result.alpha !== 0.4) {
  throw new Error(`manual view verification failed: ${JSON.stringify(result)}`);
}

await page.evaluate(() => {
  document.querySelector('#playground')?.scrollIntoView({ block: 'start', behavior: 'instant' });
});
await new Promise((resolve) => setTimeout(resolve, 500));
const playground = await page.$('#playground');
await playground.screenshot({ path: 'scripts/manual-view-check.png' });

console.log(JSON.stringify(result));
await browser.close();
