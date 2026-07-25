import { defineConfig } from 'tsdown';

export default defineConfig({
  entry: ['src/index.ts', 'src/worker/heatmap-worker.ts'],
  format: ['esm'],
  // TS 7 has no stable programmatic API yet — use oxc-based dts generation
  dts: { oxc: true },
  clean: true,
  deps: { neverBundle: ['pixi.js'] },
});
