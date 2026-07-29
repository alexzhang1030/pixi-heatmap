# pixi-heatmap

<p>
  <img src="https://raw.githubusercontent.com/alexzhang1030/pixi-heatmap/main/docs/public/logo.png" alt="pixi-heatmap logo" width="72" height="72" align="left" />
  Blended GPU heatmaps for <strong>PixiJS v8</strong> — smooth KDE-style density fields, a validated <strong>500k-point desktop direct path</strong>, and one code path for <strong>WebGL and WebGPU</strong>.
</p>

<br clear="left" />

```
npm i pixi-heatmap pixi.js
```

## Why

- **Two render passes.** Points are splatted as instanced quads with additive blending into a half-float accumulation texture (R = density, G = diagnostic weight), then a direct mesh colorizes it through a 256×1 gradient LUT. Static data splats exactly once; unchanged frames cost ~0 ms.
- **Fill-rate frugal.** A compact quadratic kernel discards fragments outside its circular support. Adaptive-resolution accumulation scales from 1.0× to 0.25× with bilinear upscale, driven by a frame-time EMA feedback loop with hysteresis.
- **CPU-frugal.** Reused typed-array stores, scratch tables, and capped transferable worker buffers keep bulk data allocation-light; staging-only append uploads and grid aggregation cut upload volume and dense instance counts.
- **Dual backend by design.** Every shader ships as GLSL ES 3.00 + WGSL. The balanced path uses `rgba16float` accumulation (renderable + blendable in WebGL2 via `EXT_color_buffer_float`, core in WebGPU) with an `rgba8unorm` fallback. High precision uses `rgba32float` when WebGL exposes float blending and linear float filtering or the WebGPU device enables `float32-blendable` and `float32-filterable`.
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
| `maxIntensity` | `number \| 'auto'` | `10` | Normalization domain. `'auto'` calibrates snapshot-keyed, accumulation-format-aware kernel peaks across radius; full aggregation workers return the five calibration samples with their result. |
| `accumulationPrecision` | `'balanced' \| 'high'` | `'balanced'` | High precision prefers 32-bit float accumulation when the renderer exposes float blending and linear filtering, then falls back through the balanced formats. |
| `resolution` | `number \| 'adaptive'` | `'adaptive'` | Accumulation texture scale. |
| `aggregation` | `boolean` | `true` | Keep up to 12,000 active radius-following points as direct raw splats, blend gradually through 20,000 points, then use a continuous bilinear grid with sparse outlier support. |
| `aggregationCellSize` | `number` | `radius / 4` | Bin size in px. |
| `aggregationMode` | `'sum'` | `'sum'` | Combine overlapping point values by summation. |
| `worker` | `boolean \| 'auto'` | `'auto'` | Offload aggregation to a Web Worker; falls back to inline. |
| `decay` | `number` | `0` | Per-frame fade factor for streaming/trails (0 = off, no ping-pong RT allocated). |
| `minOpacity` | `number` | `0` | Alpha floor for faint areas. |

### Methods

`setPoints(points)` · `setRaw(interleavedFloat32, count?)` · `addPoint(point)` · `clear()` · `moveTo(x, y)` · `moveBy(dx, dy)` · `zoomTo(scale, anchorX?, anchorY?)` · `zoomBy(factor, anchorX?, anchorY?)` · `rotateTo(radians, anchorX?, anchorY?)` · `rotateBy(delta, anchorX?, anchorY?)` · `setOpacity(opacity)` · `setZoom(zoom)` (kernel compensation) · `resumeAutoZoom()` · `setRadius(r)` · `setGradient(g)` · `setMaxIntensity(v)` · `setMinOpacity(v)` · `resize(w, h)` · `update(renderer)` (call every frame, or `attach(renderer)` once for the prerender hook) · `destroy()`

Points are `{ x: number; y: number; value?: number }` (`value` defaults to 1). Coordinates and values must remain finite after Float32 encoding, values are non-negative, and zero-value records are discarded.
`setRaw` accepts allocation-light interleaved `(x, y, weight)` triples with the same constraints.
View anchors use the layer parent's coordinates; a layer on `app.stage` accepts canvas coordinates directly.
`minZoom` and `maxZoom` clamp the effective zoom reported by `heatmap.zoom`; viewport and layer display transforms continue through their full range. This caps the derived kernel radius and aggregation cell size during extreme zoom.
Automatic kernel compensation assumes uniform display scaling, including rotation. With non-uniform scale or skew, compensation follows the transformed local x-axis magnitude.
Float16 targets apply a power-of-two accumulation scale for legal high weights. The rgba8 fallback applies per-add quantization-aware scaling and represents high dynamic ranges as a saturated degraded field.
High precision doubles accumulation-texture memory relative to `rgba16float`; WebGPU applications enable the optional `float32-blendable` and `float32-filterable` device features to activate it.

## TypeScript compatibility

TypeScript 5 checks the published declarations directly. With TypeScript 6 or 7, enable `"skipLibCheck": true`; PixiJS 8.19 still installs `@webgpu/types` while those TypeScript releases also provide WebGPU globals in `lib.dom`.

## PixiJS WebGPU compatibility

The WebGPU target-format integration is validated with PixiJS 8.19. Runtime startup checks the private renderer shape used by the compatibility shim and reports a clear error when that shape changes.

## Performance

The docs playground exercises 1k–150k points and reports the CPU time spent inside `heatmap.update()`. Its steady-state reading describes a populated, dirty-gated field. `scripts/verify-draw-calls.mjs` separately validates the 500k-point desktop direct path with `aggregation: false` and `worker: false`: one splat draw plus one colorize draw.

The pixi-viewport demo uses the exact high-precision direct path with a fixed accumulation resolution for deterministic rapid zoom reversals and preserved density detail across its wide camera range. Playground and real-world demos exercise aggregation, Worker behavior, and adaptive resolution over bounded zoom ranges.

At 1920×1080, one `rgba16float` RT uses about 15.82 MiB at 1.0×, 3.96 MiB at 0.5×, and 0.99 MiB at 0.25×; `rgba32float` uses twice those amounts. Point storage uses 12 B/point on the CPU, 12 B/point for master GPU instances, and 4 B/point for decay-age metadata; the LUT uses 1 KiB. In-flight worker aggregation uses one 12 B/point buffer for raw/centroid jobs or one 24 B/point buffer for continuous jobs, with returned buffers retained under a 64 MiB cap. Aggregation scratch, result pools, and staging capacity add data-dependent CPU/GPU memory. Master buffers grow geometrically and shrink after a fourfold dataset reduction. Decay allocates a second RT when `decay > 0`.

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
pnpm docs:check-zoom-flicker       # adjacent-frame luminance continuity during wheel zoom
pnpm docs:check-viewport-zoom-flicker # 150k pixi-viewport fast round-trip continuity
pnpm docs:check-zoom-bounds        # viewport scale stays independent from effective zoom bounds
pnpm docs:check-realworld          # real-world stacking, shared zoom transform, clamp bounds, pixels
```

## Credits

Built on [PixiJS](https://pixijs.com/). Pipeline design informed by the heatmap implementations of [mapbox-gl](https://www.mapbox.com/blog/introducing-heatmaps-in-mapbox-gl-js) and [deck.gl](https://deck.gl/docs/api-reference/aggregation-layers/heatmap-layer), and by [pyalot/webgl-heatmap](https://github.com/pyalot/webgl-heatmap).

## License

MIT
