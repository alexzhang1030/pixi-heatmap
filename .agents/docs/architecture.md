# Architecture

Two layers, one code path for both GPU backends.

```
data layer (optionally in a Worker)     GPU layer (main thread, Pixi v8)
┌──────────────────┐                  ┌────────────────────────────────────┐
│ PointStore        │  dirty ranges  │ IntensityPass                       │
│  Float32Array +   │────────────────▶│  instanced quads                    │
│  birth frames     │  transferable   │  524,288/draw desktop, 512 iOS     │
│ GridAggregator    │  double-buffer  │  compact quadratic kernel in FS,    │
│  bounded dense or │                 │  blendMode 'add'                    │
│  exact hash grid  │                 │  → RenderTexture rgba16float        │
│  weighted centroid│                 │  (adaptive resolution 0.25–1.0×)    │
└──────────────────┘                  │                                    │
                                      │  R = density, G = count             │
                                      │ DecayPass (optional multiply)       │
                                      │ ColorizeMesh (one direct draw,       │
                                      │  LUT 256×1, alpha threshold, uMax)  │
                                      │ AdaptiveController (frame-time EMA) │
                                      └────────────────────────────────────┘
```

Boundary rationale:

- **Data/GPU split at the buffer boundary** — the only thing crossing is typed-array ranges. That is what makes the Worker optional rather than architectural: the same pure aggregation module runs on either side.
- **GL stays on the main thread; Workers only prepare data** — Safari's worker-WebGL support is unreliable (2D-only OffscreenCanvas in 16.4), and Pixi's WebWorkerAdapter can't save us there.
- **Two GPU draws for a 150k-point desktop replacement** — one large instanced splat into a half-float RT, then one direct LUT mesh. The direct display mesh samples the accumulation RT in layer-local UVs and removes Pixi's filter input-capture draw. Constructed, cleared, and exhausted layers keep the display mesh non-renderable, so an empty frame adds zero draws.
- **Instance capacity follows the dataset** — desktop buffers grow from 512 to 524,288 instances per draw, reducing the 500k headline workload to one splat draw. iOS uses a 512-instance ceiling for the historical WebKit instancing limit. A fourfold size reduction triggers a geometric shrink.
- **Aggregation chooses a bounded dense grid or exact hash fallback** — in-bounds pixel worlds use generation-stamped typed arrays; unbounded or out-of-range coordinates use the exact spatial hash. Both paths preserve insertion order and float results.
- **Typed replacement is a first-class boundary** — `setRaw(Float32Array, count?)` copies interleaved triples directly into `PointStore`; object projection stays available through `setPoints`.
- **Synchronous aggregation owns a bounded result pool** — results copy out of the shared aggregation scratch so same-frame jobs stay independent, then return to a four-buffer best-fit pool after staging. Repeated inline aggregation reaches a zero-allocation steady state.
- **Normalization is manual-first (`maxIntensity`)** — deck.gl's auto max-reduction costs 50–100 ms at 2048²; ours is debounced and off the hot path.

Deep research backing these choices lives in the session plan (mapbox/deck.gl/kepler.gl internals, TBDR fill-rate analysis, float-format support matrices from web3dsurvey).

## Zoom semantics: screen-stable density

`zoom` means **the display scale the layer is shown at**, and the effective kernel radius is `radius / zoom` — blobs keep a constant on-screen size at any zoom (the deck.gl `radiusPixels` model), which is what makes geographic-style data readable while zooming. The alternative (`radius * zoom`, web-map "zoom level" semantics where the data is re-projected but the layer stays screen-sized) double-scales when the layer itself is transformed: local radius × scale² on screen.

By default the layer auto-tracks its current global scale every `update()` (column length `sqrt(a²+b²)` — rotation-invariant, so viewport rotation is free) and re-splats on >0.1% relative change. Parented layers read that scale through `getGlobalTransform()` so a viewport scale change reaches the heatmap during the same prerender frame. That is what makes pixi-viewport zero-configuration: pan and rotation need nothing, zoom follows automatically. `setZoom()` pins the value and disables tracking; `resumeAutoZoom()` re-enables it. Re-splat on zoom change is inherent to screen stability — every screen-stable heatmap pays it.

`minZoom` and `maxZoom` clamp the effective zoom used by kernel compensation. Auto-tracked parent scale and manual `setZoom()` share this clamp, and the public `zoom` getter reports the effective value. Pixi display transforms continue across their full range. Outside the configured range, the on-screen kernel changes with the viewport while its local radius and default aggregation cell stay bounded; this prevents extreme zoom-out from merging the field into one oversized aggregate.

With `maxIntensity: "auto"`, the normalization estimate **follows the zoom-driven radius change**. Each data-domain refresh computes format-aware kernel peaks at `0.25×`, `0.5×`, `1×`, `2×`, and `4×` the current radius. The `rgba16float` path refines the strongest modes at accumulation-pixel centers and reproduces the binary16 conversion after each source splat, so the LUT domain follows the field stored in the render texture when dense fractional additions reach a precision step. The `rgba8unorm` path keeps the mathematical peak used to pre-scale weights. Unseen radii use log-log interpolation or extrapolation from the closest cached pair, with the growth exponent bounded to `[0, 2]`, the strongest splat as the lower bound, and total positive splat weight as the upper bound. This calibration captures path-like, sparse, and area-filling datasets while keeping every interactive zoom update bounded by the 128-entry cache. After 150 ms at a radius, a refined kernel-overlap peak computed from actual splat coordinates enters the cache; revisiting the radius restores that sampled domain immediately across frame rates and zoom paths. Refined corrections above a 0.1% relative threshold cross to their target over a 120 ms log-space smoothstep on float accumulation targets. Aggregated layers retain the complete aggregation splat source and extend it as incremental batches land, so zoom normalization describes the points actually splatted into the texture. Data changes refresh the calibration through the existing 250 ms streaming throttle. In the float format normalization changes are uniform writes; `rgba8unorm` uses the re-splat the zoom change already schedules.

The default aggregation cell follows the effective local kernel radius at `effectiveRadius / 4`. Radius-following datasets up to 16,384 points retain their raw splat source across zoom frames; only the kernel radius and transform evolve. Larger datasets distribute each source point bilinearly across the four surrounding grid nodes, so node positions and weights evolve continuously as the cell size changes while conserving total weight. A smoothstep driven by the theoretical node-to-source ratio blends the grid field into raw points from `0.75` to `1.0` compression, with transient output capped at twice the source count. Zoom-driven cell changes for the larger path rebuild at 16 ms frame cadence: the first zoom frame submits immediately, continued input keeps the latest requested cell size queued behind any in-flight Worker job, and each valid intermediate result can land during the gesture. The current accumulation texture remains visible until each replacement result lands. Auto-intensity refinement enters the radius cache when a result's captured cell size matches the current cell size, preserving path-independent samples through backpressure. An explicit `aggregationCellSize` remains fixed in local coordinates and keeps weighted-centroid bins.

Adaptive-resolution changes also wait for a pending aggregation replacement. The layer first splats the replacement into the populated current target, then applies the adaptive scale and immediately splats into the resized target on the following frame. This keeps the display texture populated across the resolution transition.

## Manual view transforms

`HeatmapLayer` exposes allocation-free view helpers for Pixi-only scenes: `moveTo` / `moveBy`, `zoomTo` / `zoomBy`, and `rotateTo` / `rotateBy`. Zoom and rotation accept an anchor in parent coordinates and preserve the local point beneath that anchor, which makes pointer-centered controls independent of `pixi-viewport`. The helpers update Pixi's ordinary position, scale, and rotation fields, so scene-graph composition and renderer culling keep their standard behavior.

Visual scale and kernel compensation have separate controls. `zoomTo` and `zoomBy` transform the layer and synchronize the screen-stable kernel immediately while auto tracking is active. `setZoom` pins kernel compensation for integrations that manage display transforms elsewhere. `setOpacity` validates a 0–1 value and writes the layer's normal Pixi alpha.

## Decay history survives rebuilds

`PointStore` records each point's birth frame. A radius, zoom, resize, or adaptive-resolution rebuild multiplies retained source weights by `retention^age` before re-splatting, so the reconstructed field matches the current ping-pong texture. Every 60 decay frames, contributions below the active texture format's precision floor are removed and the surviving history is rebased to the current frame.

## The layer's width/height are also its accumulation-texture size

`width`/`height` double as the RenderTexture pixel size (× resolution scale). They must be **pixel-magnitude numbers** — a geographic world in raw meters (NYC ≈ 54 km) asks for a 54147×51859 texture, past every GPU's 8192/16384 cap, and the splat silently renders nothing. For map-scale worlds, shrink the shared world space (the docs map demo uses 1 unit = 50 m, `WORLD_SCALE` in `ViewportDemo.client.vue`) so tiles, points and the layer all live in ~1k-unit coordinates.
