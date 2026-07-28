# pixi-heatmap

<p>
  <img src="https://raw.githubusercontent.com/alexzhang1030/pixi-heatmap/main/docs/public/logo.png" alt="pixi-heatmap logo" width="72" height="72" align="left" />
  Blended GPU heatmaps for <strong>PixiJS v8</strong> — smooth KDE-style density fields (not heat blocks), <strong>500k points at 120 fps</strong>, on <strong>WebGL and WebGPU</strong> with a single code path.
</p>

<br clear="left" />

```
npm i pixi-heatmap pixi.js
```

## Why

- **Two render passes.** Points are splatted as instanced quads with additive blending into a half-float accumulation texture (R = density, G = count), then a direct mesh colorizes it through a 256×1 gradient LUT. Static data splats exactly once; unchanged frames cost ~0 ms.
- **Fill-rate frugal.** Compact quadratic kernel (quads carry zero wasted area), adaptive-resolution accumulation (1.0× → 0.25× with bilinear upscale), driven by a frame-time EMA feedback loop with hysteresis.
- **CPU-frugal.** Reused typed-array stores, scratch tables, and transferable worker buffers keep bulk data allocation-free; dirty-range uploads and near-lossless grid binning cut upload volume and dense instance counts.
- **Dual backend by design.** Every shader ships as GLSL ES 3.00 + WGSL. `rgba16float` accumulation (renderable + blendable in WebGL2 via `EXT_color_buffer_float` ~99.9%, core in WebGPU) with an `rgba8unorm` fallback. No point sprites, no readbacks, no 32-bit float blending.
- **Battle-tested techniques.** The pipeline follows the mapbox-gl / deck.gl heatmap implementations; instance buffers grow geometrically to 524,288 points per desktop draw while iOS uses a 512-instance driver-safe ceiling.

## Quick start

```ts
import { Application } from 'pixi.js';
import { HeatmapLayer } from 'pixi-heatmap';

const app = new Application();
await app.init({ background: '#0b0e14', resizeTo: window });
document.body.appendChild(app.canvas);

const heatmap = new HeatmapLayer({
  width: app.screen.width,
  height: app.screen.height,
  radius: 40,
  minZoom: 0.5,
  maxZoom: 16,
});

heatmap.setPoints([
  { x: 120, y: 80, value: 1 },
  { x: 300, y: 200, value: 0.6 },
  // ... up to 500k+ points
]);

app.stage.addChild(heatmap);
app.ticker.add(() => heatmap.update(app.renderer)); // dirty-gated: cheap when nothing changed
```

Dynamic data (cursor trails, live streams):

```ts
const heatmap = new HeatmapLayer({
  width: 800,
  height: 600,
  radius: 25,
  decay: 0.04, // heat fades over time — perfect for trails
});

app.ticker.add(() => {
  heatmap.addPoint({ x: cursor.x, y: cursor.y, value: 1 });
  heatmap.update(app.renderer);
});
```

Manual view controls with Pixi alone:

```ts
// Parent-space anchors keep the cursor's world point fixed.
heatmap.moveBy(deltaX, deltaY);
heatmap.zoomBy(1.2, cursorX, cursorY);
heatmap.rotateBy(Math.PI / 12, canvasCenterX, canvasCenterY);
heatmap.setOpacity(0.75);

// Absolute variants are available for reset buttons and saved views.
heatmap.moveTo(0, 0);
heatmap.zoomTo(1);
heatmap.rotateTo(0);
```

## API

### `new HeatmapLayer(options)`

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `width`, `height` | `number` | — | Layer size in pixels. **Required.** |
| `radius` | `number` | `25` | Kernel radius in px. |
| `minZoom` | `number` | unset | Lower bound for effective kernel compensation and radius-derived aggregation. |
| `maxZoom` | `number` | unset | Upper bound for effective kernel compensation and radius-derived aggregation. |
| `gradient` | `Record<number, string>` | blue → cyan → yellow → red | Color ramp stops (offsets 0–1). |
| `maxIntensity` | `number \| 'auto'` | `10` | Normalization domain. `'auto'` calibrates cached, accumulation-format-aware kernel peaks across radius, applies physical bounds, and eases refined corrections on float targets through CPU-only estimation. |
| `resolution` | `number \| 'adaptive'` | `'adaptive'` | Accumulation texture scale. |
| `aggregation` | `boolean` | `true` | Keep up to 16,384 radius-following points as raw splats, then use a continuous bilinear grid for larger datasets. |
| `aggregationCellSize` | `number` | `radius / 4` | Bin size in px. |
| `aggregationMode` | `'sum' \| 'mean'` | `'sum'` | Mean divides density by per-pixel count (free — count rides the green channel). |
| `worker` | `boolean \| 'auto'` | `'auto'` | Offload aggregation to a Web Worker; falls back to inline. |
| `decay` | `number` | `0` | Per-frame fade factor for streaming/trails (0 = off, no ping-pong RT allocated). |
| `minOpacity` | `number` | `0` | Alpha floor for faint areas. |

### Methods

`setPoints(points)` · `setRaw(interleavedFloat32, count?)` · `addPoint(point)` · `clear()` · `moveTo(x, y)` · `moveBy(dx, dy)` · `zoomTo(scale, anchorX?, anchorY?)` · `zoomBy(factor, anchorX?, anchorY?)` · `rotateTo(radians, anchorX?, anchorY?)` · `rotateBy(delta, anchorX?, anchorY?)` · `setOpacity(opacity)` · `setZoom(zoom)` (kernel compensation) · `resumeAutoZoom()` · `setRadius(r)` · `setGradient(g)` · `setMaxIntensity(v)` · `setMinOpacity(v)` · `resize(w, h)` · `update(renderer)` (call every frame, or `attach(renderer)` once for the prerender hook) · `destroy()`

Points are `{ x: number; y: number; value?: number }` (`value` defaults to 1).
`setRaw` accepts allocation-light interleaved `(x, y, weight)` triples.
View anchors use the layer parent's coordinates; a layer on `app.stage` accepts canvas coordinates directly.
`minZoom` and `maxZoom` clamp the effective zoom reported by `heatmap.zoom`; viewport and layer display transforms continue through their full range. This caps the derived kernel radius and aggregation cell size during extreme zoom.

## TypeScript compatibility

TypeScript 5 checks the published declarations directly. With TypeScript 6 or 7, enable `"skipLibCheck": true`; PixiJS 8.19 still installs `@webgpu/types` while those TypeScript releases also provide WebGPU globals in `lib.dom`.

## Performance

Measured in the docs playground (M-series MacBook, 1080p-ish canvas, 500k points, aggregation + worker on): **120 fps (display-capped), ≤ 0.5 ms main-thread update per frame**, identical behavior on WebGL and WebGPU.

Steady-state memory: one adaptive-resolution `rgba16float` RT (~16 MB at 0.5× 1080p, ~4 MB at 0.25×), 12 B/point CPU store, 12 B/point GPU instance data, 4 B/point decay-age metadata, and a 1 KB LUT. Buffers grow geometrically and shrink after a fourfold dataset reduction. The decay ping-pong RT is allocated when `decay > 0`.

## Docs & playground

The `docs/` workspace is a Nuxt 4.5 SSR site with live demos and a benchmark playground (backend toggle, 1k–150k points, worker/aggregation/adaptive switches, FPS readout):

```
pnpm install
pnpm build       # build the library
pnpm docs:dev    # http://localhost:3000
```

## Development

```
pnpm build        # tsdown (ESM + oxc-based d.ts)
pnpm typecheck    # tsc --noEmit (TypeScript 7, native)
pnpm lint         # oxlint
pnpm test         # vitest — data layer, gradient, aggregation, adaptive controller
node scripts/verify-heatmap.mjs   # headless-Chrome e2e: both backends, pixel readback
node scripts/verify-draw-calls.mjs # 500k direct path: one splat draw + one colorize draw
node scripts/stress-heatmap.mjs   # playground static + trail-mode stress, saves screenshots
node scripts/check-playground-zoom-extremes.mjs webgl # min/fit zoom retain the red endpoint
pnpm docs:check-cursor             # homepage cursor alignment at DPR 2
pnpm docs:check-zoom-bounds        # viewport scale stays independent from effective zoom bounds
```

## Credits

Built on [PixiJS](https://pixijs.com/). Pipeline design informed by the heatmap implementations of [mapbox-gl](https://www.mapbox.com/blog/introducing-heatmaps-in-mapbox-gl-js) and [deck.gl](https://deck.gl/docs/api-reference/aggregation-layers/heatmap-layer), and by [pyalot/webgl-heatmap](https://github.com/pyalot/webgl-heatmap).

## License

MIT
