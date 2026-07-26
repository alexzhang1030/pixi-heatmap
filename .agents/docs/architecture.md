# Architecture

Two layers, one code path for both GPU backends.

```
data layer (optionally in a Worker)     GPU layer (main thread, Pixi v8)
┌──────────────────┐                  ┌────────────────────────────────────┐
│ PointStore        │  dirty ranges  │ IntensityPass                       │
│  Float32Array     │────────────────▶│  instanced quads (512/chunk)        │
│ GridAggregator    │  transferable   │  compact quadratic kernel in FS,    │
│  spatial hash +   │  double-buffer  │  blendMode 'add'                    │
│  weighted centroid│                 │  → RenderTexture rgba16float        │
└──────────────────┘                  │  (adaptive resolution 0.25–1.0×)    │
                                      │  R = density, A = count             │
                                      │ DecayPass (optional multiply)       │
                                      │ ColorizeFilter (LUT 256×1,          │
                                      │  alpha-fade threshold, uMax, frame→ │
                                      │  intensity map via sprite matrix)   │
                                      │ AdaptiveController (rAF EMA loop)   │
                                      └────────────────────────────────────┘
```

Boundary rationale:

- **Data/GPU split at the buffer boundary** — the only thing crossing is typed-array ranges. That is what makes the Worker optional rather than architectural: the same pure aggregation module runs on either side.
- **GL stays on the main thread; Workers only prepare data** — Safari's worker-WebGL support is unreliable (2D-only OffscreenCanvas in 16.4), and Pixi's WebWorkerAdapter can't save us there.
- **Two render passes, not N** — splat accumulation into a half-float RT, then one LUT colorize. Every production heatmap (mapbox-gl, deck.gl) converged on this; fill rate is the only scarce resource, so the accumulation RT is adaptive-resolution (0.25–1.0×) with bilinear upscale.
- **Instanced quads chunked at 512 instances** — iOS ≤16 silently renders nothing above 507 instances (three.js #32597); chunking costs nothing (same-pipeline draw calls are cheap) and dodges the bug class.
- **Normalization is manual-first (`maxIntensity`)** — deck.gl's auto max-reduction costs 50–100 ms at 2048²; ours is debounced and off the hot path.

Deep research backing these choices lives in the session plan (mapbox/deck.gl/kepler.gl internals, TBDR fill-rate analysis, float-format support matrices from web3dsurvey).

## Zoom semantics: screen-stable density

`zoom` means **the display scale the layer is shown at**, and the effective kernel radius is `radius / zoom` — blobs keep a constant on-screen size at any zoom (the deck.gl `radiusPixels` model), which is what makes geographic-style data readable while zooming. The alternative (`radius * zoom`, web-map "zoom level" semantics where the data is re-projected but the layer stays screen-sized) double-scales when the layer itself is transformed: local radius × scale² on screen.

By default the layer auto-tracks its `worldTransform` scale every `update()` (column length `sqrt(a²+b²)` — rotation-invariant, so viewport rotation is free) and re-splats on >0.1% relative change. That is what makes pixi-viewport zero-configuration: pan and rotation need nothing, zoom follows automatically. `setZoom()` pins the value and disables tracking; `resumeAutoZoom()` re-enables it. Re-splat on zoom change is inherent to screen stability — every screen-stable heatmap pays it.

With `maxIntensity: "auto"`, the normalization estimate **follows the zoom-driven radius change**: the moment the radius changes, the current max is rescaled by `(r_new/r_old)²` — the auto max comes from the hottest kernel-weighted neighborhood, and that peak scales ~ r² with the kernel radius (dense data — exactly the cells that produce the max). This instant rescale is what keeps a zoom stream from pulsing: without it the max only catches up in 250 ms throttle steps and the whole field oscillates saturated↔dim at the throttle cadence. The throttled re-estimate (250 ms during streams) plus one trailing estimate once the zoom has settled 150 ms (`_autoMaxPending` flushed in `_render`) converge the r² approximation to the true value. In the float format both the rescale and the correction are uniform updates only; `rgba8unorm` needs the re-splat the zoom change already schedules.

## The layer's width/height are also its accumulation-texture size

`width`/`height` double as the RenderTexture pixel size (× resolution scale). They must be **pixel-magnitude numbers** — a geographic world in raw meters (NYC ≈ 54 km) asks for a 54147×51859 texture, past every GPU's 8192/16384 cap, and the splat silently renders nothing. For map-scale worlds, shrink the shared world space (the docs map demo uses 1 unit = 50 m, `WORLD_SCALE` in `ViewportDemo.client.vue`) so tiles, points and the layer all live in ~1k-unit coordinates.
