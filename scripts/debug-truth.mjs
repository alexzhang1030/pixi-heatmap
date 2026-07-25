// CPU ground truth for the seeded parity dataset: estimator vs the true
// continuous splat-field peak, for raw and aggregated points, at 22.4k/100k.
import {
  aggregatePoints,
  createAggregationScratch,
  estimateMaxIntensity,
} from '../dist/index.mjs';

const W = 718;
const H = 384;
const RADIUS = 35;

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

function makePoints(count) {
  const rng = mulberry32(1234);
  const clusters = [];
  for (let i = 0; i < 7; i++) {
    clusters.push({ cx: rng() * W, cy: rng() * H, spread: 40 + rng() * 120 });
  }
  const data = new Float32Array(count * 3);
  for (let i = 0; i < count; i++) {
    const c = clusters[i % clusters.length];
    data[i * 3] = c.cx + (rng() + rng() - 1) * c.spread;
    data[i * 3 + 1] = c.cy + (rng() + rng() - 1) * c.spread;
    data[i * 3 + 2] = 0.4 + rng() * 0.6;
  }
  return data;
}

// True continuous field peak: f(x) = sum w*K(dist/radius), K=(1-t^2)^2,
// evaluated on a fine grid (step ~radius/16) with a bucket accelerator.
function truePeak(data, count, radius) {
  const bc = radius; // bucket cell -> 3x3 buckets cover the kernel support
  const buckets = new Map();
  for (let i = 0; i < count; i++) {
    const bx = Math.floor(data[i * 3] / bc);
    const by = Math.floor(data[i * 3 + 1] / bc);
    const key = bx * 100000 + by;
    let arr = buckets.get(key);
    if (!arr) buckets.set(key, (arr = []));
    arr.push(i);
  }
  const step = radius / 16;
  const r2 = radius * radius;
  let max = 0;
  let maxX = 0;
  let maxY = 0;
  for (let y = -radius; y <= H + radius; y += step) {
    for (let x = -radius; x <= W + radius; x += step) {
      const bx = Math.floor(x / bc);
      const by = Math.floor(y / bc);
      let sum = 0;
      for (let dx = -1; dx <= 1; dx++) {
        for (let dy = -1; dy <= 1; dy++) {
          const arr = buckets.get((bx + dx) * 100000 + by + dy);
          if (!arr) continue;
          for (const i of arr) {
            const ddx = data[i * 3] - x;
            const ddy = data[i * 3 + 1] - y;
            const d2 = ddx * ddx + ddy * ddy;
            if (d2 >= r2) continue;
            const k = 1 - d2 / r2;
            sum += data[i * 3 + 2] * k * k;
          }
        }
      }
      if (sum > max) {
        max = sum;
        maxX = x;
        maxY = y;
      }
    }
  }
  return { max, maxX, maxY };
}

for (const count of [22400, 100000]) {
  const raw = makePoints(count);
  const scratch = createAggregationScratch();
  const estRaw = estimateMaxIntensity(raw, count, RADIUS, scratch);
  const truthRaw = truePeak(raw, count, RADIUS);

  const aggOut = new Float32Array(count * 3);
  const aggCount = aggregatePoints(raw, count, RADIUS / 4, aggOut, scratch);
  const estAgg = estimateMaxIntensity(aggOut, aggCount, RADIUS, scratch);
  const truthAgg = truePeak(aggOut, aggCount, RADIUS);

  console.log(`N=${count}`);
  console.log(
    `  raw: estimate=${estRaw.toFixed(1)} truth=${truthRaw.max.toFixed(1)} at (${truthRaw.maxX.toFixed(0)},${truthRaw.maxY.toFixed(0)}) ratio=${(estRaw / truthRaw.max).toFixed(3)}`,
  );
  console.log(
    `  agg(${aggCount} pts): estimate=${estAgg.toFixed(1)} truth=${truthAgg.max.toFixed(1)} ratio=${(estAgg / truthAgg.max).toFixed(3)}`,
  );
  console.log(`  agg/raw true-peak inflation=${(truthAgg.max / truthRaw.max).toFixed(3)}`);
}
