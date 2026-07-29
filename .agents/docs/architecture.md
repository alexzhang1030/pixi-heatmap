# Architecture

Two layers, one code path for both GPU backends.

```
data layer (optionally in a Worker)     GPU layer (main thread, Pixi v8)
┌──────────────────┐                  ┌────────────────────────────────────┐
│ PointStore        │  dirty ranges  │ IntensityPass                       │
│  Float32Array +   │────────────────▶│  instanced quads                    │
│  birth frames     │  immutable      │  524,288/draw desktop, 512 iOS     │
│ GridAggregator    │  worker jobs    │  compact quadratic kernel in FS,    │
│  bounded dense or │                 │  blendMode 'add'                    │
│  exact hash grid  │                 │  → RenderTexture rgba16/32float     │
│  weighted centroid│                 │  (adaptive resolution 0.25–1.0×)    │
└──────────────────┘                  │                                    │
                                      │  R = density, G = diagnostic weight │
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
- **PointStore owns the public numeric contract** — coordinates and values must remain finite after Float32 encoding, values are non-negative, and the total positive weight must fit Float32. Zero-weight records are discarded at ingestion, so strategy selection and worker coverage operate on the active density source. Replacement validation finishes before store mutation, so rejected input preserves the current field.
- **Worker coverage belongs to HeatmapLayer** — the bridge owns one immutable in-flight request. Each request captures its source range, generation, source identity, aggregation configuration, cell size, and bounds. The layer retains `desiredEnd` and `coveredEnd`, validates all three identities on completion and again at the frame-boundary apply step, and resubmits the uncovered tail after backpressure clears.
- **Settled centroid streams converge to one field** — append batches splat immediately, then a bounded rebase policy reconciles the field after 500 ms of input idle, 32 append batches, a 5% tail of at least 1,024 points, or five seconds since the previous full result. The same source sequence and configuration settles to the same output across append batch boundaries while low-frequency streams avoid one full rebuild per point.
- **Direct appends upload through staging** — stable append frames leave the master GPU instance buffer untouched. A later radius, resize, normalization, or replacement rebuild synchronizes the master buffer once from `PointStore`.
- **WebGPU compatibility is checked at the private API boundary** — the target-format shim validates the PixiJS 8.19 renderer shape before patching it and raises a targeted compatibility error when the required internals change.
- **Accumulation precision is an explicit quality boundary** — `balanced` selects the existing half-float or normalized fallback. `high` selects `rgba32float` when WebGL exposes float blending plus linear float filtering, or when the WebGPU device exposes `float32-blendable` plus `float32-filterable`. The resolved format participates in snapshot identity and normalization.
- **Synchronous aggregation owns a bounded result pool** — results copy out of the shared aggregation scratch so same-frame jobs stay independent, then return to a four-buffer best-fit pool after staging. Repeated inline aggregation reaches a zero-allocation steady state.
- **Worker aggregation compacts in place** — radius-following raw snapshots use the direct staging path, centroid jobs transfer one input-sized buffer, and continuous jobs reserve one double-capacity buffer for the grid/raw blend. Results report the effective raw, grid, or blend strategy plus compression statistics. Best-fit returned buffers share a 64 MiB retention cap, bounding high-water memory across changing dataset sizes.
- **Final normalization is snapshot-scoped** — every final auto-max sample carries the source version, aggregation generation/configuration/effective strategy, covered end, dimensions, resolution scale, and accumulation format of the field it describes. A separate source-scoped zoom trajectory carries confirmed final samples across aggregation LOD keys during one gesture. Stable full aggregation workers return five radius samples; zoom replacement workers return the current-radius sample, keeping intermediate LOD latency and frame-boundary application bounded.
- **Colorization consumes summed density** — the R channel carries `Σ(k² × value)`. The G channel remains available for diagnostics; the public aggregation mode exposes `sum`.

Deep research backing these choices lives in the session plan (mapbox/deck.gl/kepler.gl internals, TBDR fill-rate analysis, float-format support matrices from web3dsurvey).

## Zoom semantics: screen-stable density

`zoom` means **the display scale the layer is shown at**, and the effective kernel radius is `radius / zoom` — blobs keep a constant on-screen size at any zoom (the deck.gl `radiusPixels` model), which is what makes geographic-style data readable while zooming. The alternative (`radius * zoom`, web-map "zoom level" semantics where the data is re-projected but the layer stays screen-sized) double-scales when the layer itself is transformed: local radius × scale² on screen.

By default the layer auto-tracks its current global scale every `update()` (column length `sqrt(a²+b²)` — rotation-invariant) and re-splats on >0.1% relative change. Parented layers read that scale through `getGlobalTransform()` so a viewport scale change reaches the heatmap during the same prerender frame. This supports pixi-viewport's uniform scale and rotation directly. Non-uniform scale and skew use the transformed local x-axis magnitude; preserving a circular screen-space kernel under those transforms requires anisotropic radius support. `setZoom()` pins the value and disables tracking; `resumeAutoZoom()` re-enables it. Re-splat on zoom change is inherent to screen stability.

`minZoom` and `maxZoom` clamp the effective zoom used by kernel compensation. Auto-tracked parent scale and manual `setZoom()` share this clamp, and the public `zoom` getter reports the effective value. Pixi display transforms continue across their full range. Outside the configured range, the on-screen kernel changes with the viewport while its local radius and default aggregation cell stay bounded; this prevents extreme zoom-out from merging the field into one oversized aggregate.

With `maxIntensity: "auto"`, the normalization estimate **follows the zoom-driven radius change**. A stable full aggregation worker computes format-aware kernel peaks at `0.25×`, `0.5×`, `1×`, `2×`, and `4×` the current radius while it already owns the immutable splat snapshot and scratch storage. A zoom replacement worker computes the current-radius peak so intermediate LODs arrive promptly. Synchronous and raw-direct paths use the same estimator locally. Final samples use the exact `RenderSnapshot` identity. Confirmed final samples also seed a source-scoped trajectory whose identity includes the source version, generation, coverage, dimensions, resolution scale, and accumulation format. A same-source zoom intermediate consumes trajectory prediction and transient calibration. Adaptive-resolution, target-size, accumulation-format, and source changes produce a new trajectory identity and immediate calibration.

The `rgba32float` estimator uses the mathematical kernel peak with unit weight scale. The `rgba16float` estimator refines the strongest modes at accumulation-pixel centers and reproduces the binary16 conversion after each scaled source splat. A power-of-two weight scale keeps the total positive mass at or below `32,752`, so legal high weights remain finite in the texture and the colorize domain receives the same scale. The `rgba8unorm` estimator quantizes and clamps every simulated blend addition. Its weight scale gives the smallest positive snapshot contribution more than one 8-bit step, producing a visible degraded field for high dynamic ranges.

Unseen radii use log-log interpolation or extrapolation from the closest confirmed trajectory pair, with the growth exponent bounded to `[0, 2]`, the strongest splat as the lower bound, and total positive splat weight as the upper bound. After 150 ms at a radius, a refined kernel-overlap peak enters the current snapshot cache and source trajectory. Refined corrections above a 0.1% relative threshold cross to their target over a 120 ms log-space smoothstep on float accumulation targets. Aggregated layers retain the complete aggregation splat source and extend it as incremental batches land, so zoom normalization describes the points actually splatted into the texture. Data changes refresh direct and streaming calibration through the 250 ms throttle.

The default aggregation cell follows the effective local kernel radius at `effectiveRadius / 4`. Radius-following datasets up to 12,000 active points retain their raw splat source across zoom frames and bypass the Worker; only the kernel radius and transform evolve. From 12,000 to 20,000 points, a count smoothstep supplies a minimum raw component so the field enters continuous representation gradually. Larger datasets distribute each source point bilinearly across the four surrounding grid nodes, so node positions and weights evolve continuously as the cell size changes while conserving total weight. This continuity governs deposited mass; pixel-space residual remains data-, extent-, and Worker-timing-dependent when successive grids replace one another. A second smoothstep driven by the actual occupied-node-to-source ratio blends the grid field into raw points from `0.75` to `1.0` compression. Components below 1% are omitted, bounding the transition work at its visible contribution. The continuous aggregator uses a generation-stamped dense grid for bounded pixel worlds and a full-coordinate sparse hash for outliers and wide worlds. Effective raw fallbacks are reported to the layer and reused across later zoom frames.

Zoom-driven cell changes for the larger path rebuild at 16 ms frame cadence: the first zoom frame submits immediately, continued input updates the layer's desired configuration while one immutable Worker request remains in flight, and the current request submits as soon as backpressure clears. Generation and source identity gate same-source complete results used as render-only intermediate LODs; strategy, range, and zoom state further limit that path. Final synchronization requires the current configuration key. Each intermediate replaces the aggregation master at a frame boundary, re-splats at the live radius, and consumes transient trajectory normalization while the matching request runs. The matching final result eases toward its exact current-radius calibration, installs the snapshot-keyed sample, and extends the source trajectory. An explicit `aggregationCellSize` remains fixed in local coordinates and keeps weighted-centroid bins.

The live pixi-viewport example spans an 80× camera range and uses high-precision direct splats at a fixed full resolution. Its nonlinear LUT preserves low-density context and peak detail across the wide data range, while exact point identity and stable texture resolution make rapid zoom reversals deterministic. WebGPU initialization requests both float32 features required by the render target and its linear sampler. Playground and real-world examples exercise the radius-following aggregation scheduler and adaptive resolution over bounded interaction ranges.

Adaptive-resolution changes wait for a pending aggregation replacement. Public resize records the requested dimensions while a replacement is in flight. Both paths keep the populated target bound, create the resized target on the completed replacement frame, and immediately fill it before the scene renders.

## Manual view transforms

`HeatmapLayer` exposes allocation-free view helpers for Pixi-only scenes: `moveTo` / `moveBy`, `zoomTo` / `zoomBy`, and `rotateTo` / `rotateBy`. Zoom and rotation accept an anchor in parent coordinates and preserve the local point beneath that anchor, which makes pointer-centered controls independent of `pixi-viewport`. The helpers update Pixi's ordinary position, scale, and rotation fields, so scene-graph composition and renderer culling keep their standard behavior.

Visual scale and kernel compensation have separate controls. `zoomTo` and `zoomBy` transform the layer and synchronize the screen-stable kernel immediately while auto tracking is active. `setZoom` pins kernel compensation for integrations that manage display transforms elsewhere. `setOpacity` validates a 0–1 value and writes the layer's normal Pixi alpha.

## Decay history survives rebuilds

`PointStore` records each point's birth frame. A radius, zoom, resize, or adaptive-resolution rebuild multiplies retained source weights by `retention^age` before re-splatting, so the reconstructed field matches the current ping-pong texture. Every 60 decay frames, contributions below the active texture format's precision floor are removed and the surviving history is rebased to the current frame.

## The layer's width/height are also its accumulation-texture size

`width`/`height` double as the RenderTexture pixel size (× resolution scale). They must be **pixel-magnitude numbers** — a geographic world in raw meters (NYC ≈ 54 km) asks for a 54147×51859 texture, past every GPU's 8192/16384 cap, and the splat silently renders nothing. For map-scale worlds, shrink the shared world space (the docs map demo uses 1 unit = 50 m, `WORLD_SCALE` in `ViewportDemo.client.vue`) so tiles, points and the layer all live in ~1k-unit coordinates.
