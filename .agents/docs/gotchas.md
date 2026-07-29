# Gotchas

Traps already paid for, each with its why. Most are Pixi v8 / browser-GPU edge cases this library hits.

## Multiple Pixi apps on one page: `app.destroy(true)` poisons the others

Pixi 8's `renderer.destroy(true)` calls `GlobalResourceRegistry.release()`, which destroys the **globally shared** batch pool. Any other live `Application` on the page keeps `_batch` pointers into those destroyed batches and crashes on its next render (`Cannot read properties of null`). Always destroy with `app.destroy({ removeView: true }, { children: true })` — kills the renderer, skips the global pool release. (Cost: a pageerror every playground rebuild while the hero demo was alive.)

## `Shader.from()` programs are shared across every layer

Pixi caches `GlProgram` and `GpuProgram` by shader source. `Shader.destroy(true)` destroys those shared program objects, so removing one `HeatmapLayer` breaks every surviving layer with `Cannot read properties of null (reading 'aPosition')`. `IntensityPass` and `DecayPass` own their shader instances and bind groups while the cached programs stay process-wide; their cleanup uses `shader.destroy()`. `tests/lifecycle.test.ts` verifies that destroying one layer keeps both programs live for another.

## Render-target resize must rebind display resources before destroying old sources

Pixi bind groups subscribe to every bound texture source and sampler. Destroying a source synchronously destroys its subscribed bind group, so `_resizeTargets()` creates and binds the new front target before destroying the old one. The decay pass may still sample either ping-pong target; resize recreates that pass. `tests/lifecycle.test.ts` covers both the plain and decay paths, including the direct colorize mesh's resized geometry.

## Pixi 8.19 WebGPU hardcodes pipeline color format to `bgra8unorm`

`GpuStateSystem.getColorTargets` ignores the active render target's format and the pipeline cache key excludes it. Rendering into an `rgba16float` RT produces invalid command buffers that Dawn **silently drops** — no console error, just nothing rendered. Fixed per-renderer-instance in `src/webgpu-pipeline-format.ts` (`ensureWebgpuPipelineFormats`): the adaptor records the active target format, `getColorTargets` uses it, cache nests per format. Startup validates the private renderer shape tested with PixiJS 8.19 and raises a targeted compatibility error when that shape changes. An upstream format-aware cache makes the shim removable.

## Instance chunks balance driver safety, draw calls, and memory

`maxVertexBufferArrayStride` limits attribute `offset`, so byte offsets into one master buffer fail pipeline creation on WebGPU once they exceed 2048. Each chunk owns a vertex buffer with attribute offsets 0/8. Desktop capacity grows geometrically to 524,288 instances per chunk; the 500k headline workload therefore uses one accumulation draw. iOS stays at 512 because affected WebKit drivers drop larger instanced draws. A fourfold count reduction shrinks the active buffer, and excess chunks retire with one spare at most (`src/intensity/IntensityPass.ts`).

## Nitro's archiver chain needs the patched brace expansion

Nuxt 4.5 currently reaches `brace-expansion@2.1.2` through `nitropack → archiver@7 → minimatch`, which triggers `GHSA-mh99-v99m-4gvg`. pnpm's audit repair pins every vulnerable range to `brace-expansion@^5.0.8`; `minimumReleaseAgeExclude` admits that urgent patch immediately. Keep the override until Nitro adopts an Archiver release whose own dependency tree resolves to the patched line. The docs toolchain already requires Node 20.19+ or 22.12+, satisfying brace-expansion 5's engine.

`pnpm/action-setup` reads the exact `pnpm@11.17.0` version from package.json. Its workflow step leaves `version` unset; declaring a second major-only value makes the action stop before dependency installation with “Multiple versions of pnpm specified.”

## Browser probes use demo-specific hooks

The docs page runs several independent Pixi applications: `window.__playground` owns the Playground, `window.__hm` owns the viewport map, and `window.__earth` owns the billion-point demo. Browser checks scope controls and stats to the matching section, then wait for the hook's `backend` or `mode` to confirm an asynchronous rebuild. A page-wide first-button query paired with `window.__hm` once made a claimed Playground WebGPU check exercise the WebGL viewport app. Pixel verification waits for network idle before scrolling the lazy Playground into view, waits for a new heatmap UID only when the backend changes, and gates readback on a populated RT.

## Pixi's WebGPU declarations overlap TypeScript 6 and 7

PixiJS 8.19 depends on `@webgpu/types`, while TypeScript 6 and 7 also ship WebGPU globals in `lib.dom`; a consumer with full dependency declaration checking sees duplicate `GPU*` identifiers before reaching pixi-heatmap's declarations. TypeScript 5.9 validates the published tarball with full library checks. TypeScript 6/7 projects use `skipLibCheck: true`, matching this repository's `tsconfig.json`, until Pixi's declaration dependency converges with the built-in DOM types.

## Headless-Chrome GPU readback lies

- `extract.pixels` on an `rgba16float` RT or a WebGPU canvas returns all zeros (compositor/readback paths), even when the render is correct. Verify output via `extract.base64` → decode through an `Image` + 2d canvas instead.
- Screenshots of GPU canvases in headless Chrome can be blank with `preserveDrawingBuffer: false` — same reason. Never conclude "renders nothing" from a blank screenshot alone.

## A direct colorize mesh removes the filter capture draw

Pixi's filter system captures its input before running a custom filter, which adds a display draw. `HeatmapLayer` uses `ColorizeMesh`: a layer-sized quad samples the accumulation RT directly in local UVs, so transforms, clipping, tint, and alpha stay in the normal scene graph while the display costs one draw. The mesh starts non-renderable until the first accumulation target is bound, preventing its bootstrap `Texture.WHITE` from painting a false field before the first `update()`. `clear()` and exhausted decay history hide it again. The exported `ColorizeFilter` remains useful for external filter composition; its screen-clipped frame requires `calculateSpriteMatrix()` to map filter UVs back into the bound intensity texture.

`renderer.extract.canvas(stage)` renders the stage's bounds, so transform verification uses a same-task `app.render()` plus screen readback or screenshots. Headless half-float readback follows the caveat below.

## `decay` option is the fraction LOST per frame, not the retention factor
`options.decay = 0.02` means "remove 2% per frame" — the decay shader must multiply by `1 - decay`. Passing `decay` straight through as the multiplier wipes the field to ~2% every frame and looks exactly like random flickering. The semantic lives in `src/types.ts`; `HeatmapLayer._runDecay` does the inversion.

## A Mesh passed as the root of `renderer.render()` loses its blend mode

Pixi v8 consumes `blendMode` from a render group's **children**, not from the root node you hand to `renderer.render({ container })`. Our incremental splats rendered the staging mesh directly as root → every render ran with blending **off** (replace semantics) instead of `"add"`, so each batch overwrote the previous one inside its own footprint: G (flat weight) stayed ≥ 1 and looked fine, R (`k²·w`) collapsed to the latest batch — the "flickering mouse trail". Fixed by wrapping the staging mesh in a container (`IntensityPass.stagingRoot`). Tell-tale signature: instancing accumulates within one draw call but separate `renderer.render` calls into the same RT don't. Diagnose by reading raw RT floats (bind the GL framebuffer from `renderer.renderTarget.getGpuRenderTarget(...)` and `readPixels` with `RGBA/FLOAT`; `extract.pixels` can't read half-float). (Cost: a full day of false leads — decay, workers, half-float blending — before the A/B isolation.)

## A parented Mesh rendered directly (or via its parent) can no-op on WebGPU

The decay pass once became a child of a shared "frame" container (to fuse the frame into one `renderer.render()`). On WebGPU its draw then silently did nothing — while `clear: true` still wiped the ping-pong target every frame, so the trail collapsed to the latest splat. The same structure renders fine on WebGL, and the same mesh unparented works on both. Lesson: keep render roots stable and unparented; per-frame `renderer.render()` targets must own their containers. (Found by bisect: fused decay+staging, decay-as-child, decay-as-root-but-parented all failed on WebGPU only; unparenting restored the comet trail. Root cause inside pixi's render-group/transform path was not further isolated — the structural rule is what we rely on.)

## Worker requests need immutable identity and owner-held coverage

The previous latest-wins bridge paired an in-flight result with a newer callback, advancing the aggregation cursor past untouched points. A later lazy pending factory mixed an older cell-size closure with the current store and epoch. The current contract lives across `HeatmapLayer` and `WorkerAggregator`:

- `WorkerAggregator` owns one in-flight request and copies its source range into one transferable buffer during `submit()`. Radius-following raw snapshots use the direct path, centroid jobs compact within input-sized capacity, and continuous jobs reserve twice the source capacity and move their raw blend backward before writing grid nodes.
- Every immutable request captures `kind`, `start`, `end`, generation, source identity, configuration key, strategy, cell size, and bounds.
- `HeatmapLayer` owns desired and covered ends. A busy bridge returns `false`, leaving the desired end ready for submission after the current result lands.
- Completion and frame-boundary application require generation, source identity, and configuration key to match current state for synchronized results. A complete continuous result from the current source may serve as a render-only zoom intermediate while a radius-following replacement is pending; append, fixed-cell, resized, and partial results retain strict configuration matching.
- `coveredEnd < desiredEnd` schedules the remaining tail. `tests/worker-integration.test.ts` pins an append arriving during an initial full job and a cell-size change arriving during a zoom job.
- Pending results between frames use a queue so multiple synchronous completions retain their own buffers and metadata.
- The sync fallback copies shared scratch output into a bounded result pool before queueing.

Transfer buffers use best-fit reuse under a 64 MiB total retention cap. Inline results use a four-buffer best-fit pool.

## Incremental centroid batches use bounded full rebases

Two points in one cell form one centroid in a full aggregation and two splats when they arrive in separate append batches. Immediate append splats preserve streaming responsiveness. A full aggregation atomically replaces the field after 500 ms of input idle, 32 append batches, a 5% tail of at least 1,024 points, or a five-second maximum interval. This policy gives the same settled output for the same source sequence across batch boundaries and bounds full rebuild frequency for 10 Hz streams. `tests/worker-integration.test.ts` pins the idle and batch-pressure paths.

## Direct append uploads stay in staging until a rebuild

Pixi `Buffer.update(size)` uploads from byte zero because this path has no destination offset. Updating a 500k-point master chunk for one tail point therefore uploads the complete prefix. Stable direct append frames now stage the dirty tail only and mark master instance buffers stale. Radius, resize, normalization, and replacement rebuilds synchronize the complete master buffer once from `PointStore`; `tests/lifecycle.test.ts` pins this transition.

## Colorization exposes summed density

The earlier mean mode divided `R = k² × value` by `G = value`, producing `1` at the center of every isolated point and adding denominator weight across the square quad. The public mode now exposes summed density exclusively. R carries `Σ(k² × value)`, G carries diagnostic raw weight inside the circular fragment support, and colorization reads R.

## Generation stamps must wrap inside the `Int32Array` domain

Aggregation scratch stamps live in `Int32Array`, while JavaScript counters continue past signed 32-bit range. Comparing `2147483648` to the stored `-2147483648` makes every repeated cell look vacant within that call and duplicates output cells. `nextScratchGeneration()` clears stamps and returns to generation 1 before the signed wrap; `tests/aggregate.test.ts` pins the boundary.

## Measuring "flicker": separate the driver from the library

Three measurement artifacts cost real time during the trail-flicker hunt: the playground demo itself cleared the field every 600 frames (a built-in blink that poisoned every metric); whole-canvas brightness of a decaying trail oscillates with the driver period (125 Hz interval vs 120 fps rAF beat, plus decay geometry) — it is not library flicker; and 8-bit canvas alpha quantizes small per-frame changes into apparent pulsing. Verify accumulation numerically at the RT, not by eyeballing canvas brightness.

## Auto max-intensity must use the splat kernel, not raw weights

`estimateMaxIntensity` summing raw weights over radius-sized neighborhoods overestimates the true peak ~3–4× (the kernel `K(t)=max(0,1-t²)²` weights neighbors down). Normalized against that, everything but the hottest cell cores falls under the LUT alpha threshold → the heatmap renders as a mosaic of grid cells. Fixed-grid taps also make the estimate depend on translation across cell boundaries. The estimator kernel-weights neighbors like the GPU splat, evaluates actual splat coordinates, and refines the strongest candidate modes (`src/data/aggregate.ts`).

The rendered `rgba16float` peak can sit below the mathematical kernel sum once repeated fractional additions reach a binary16 precision step. The estimator samples the strongest modes at accumulation-pixel centers and applies the per-add float16 conversion in source order after accumulation scaling. The `rgba8unorm` estimator applies per-add 8-bit quantization and clamping with the same weight scale used by the splat shader.

## Zoom-stream auto max needs a stable refined-estimate anchor

The true kernel peak changes with radius according to the point distribution. Chaining predictions from the current max lets an intermediate zoom redefine later predictions; revisiting the original radius then produces a different domain and visible color pulsing. Each final cache entry carries the full render-snapshot key: source version, generation, aggregation config/effective strategy, covered end, dimensions, resolution scale, and accumulation format. Confirmed final samples also enter a source-scoped zoom trajectory spanning same-source aggregation LOD keys. A same-source zoom intermediate consumes the trajectory and receives transient normalization. Aggregated layers estimate from the retained aggregation result because raw source points describe a different splat field.

A single r² anchor overestimates growing-radius peaks on finite and path-like map structure. In the 9,367-point playground dataset, radius `923.46` produced a predicted max of `3517.51` and an exact max of `294.70`; the inflated domain faded the layer to gray during the gesture. Seed the radius cache with exact peaks at `0.25×`, `0.5×`, `1×`, `2×`, and `4×` radius, then use the closest cached pair for bounded log-log prediction. Clamp its exponent to `[0, 2]`, its lower edge to the strongest splat, and its upper edge to total positive splat weight. Full Worker jobs return these five samples with the aggregation result; frame-boundary application performs sample installation.

Snapshot-only prediction initially reset the zoom curve whenever continuous aggregation produced a new LOD key. The pixi-viewport regression then measured adjacent-frame pulses of `0.591` and `0.411`. Reusing confirmed final samples through the source trajectory, computing only the current-radius peak for zoom replacement jobs, and easing the matching final correction reduces repeated runs to `0.0765–0.0811` under the `0.085` budget. Stable full jobs still seed five radii. Intermediate results remain transient and never enter either confirmed cache.

Refined corrections can move the whole LUT domain in one frame. Float accumulation targets ease corrections above 0.1% over a 120 ms log-space smoothstep; each frame stays multiplicatively close. `rgba8unorm` keeps immediate correction because changing its normalization also requires a complete re-splat. On the 12,247-point Playground fixture, fit and minimum zoom normalize at `1024` against WebGL accumulation peaks `1029` and `1036`; both WebGL and WebGPU retain the red LUT endpoint. `tests/auto-zoom.test.ts` pins calibrated unseen radii, physical bounds, overlap recovery, cached round trips, and the refined-domain transition. `scripts/check-playground-zoom-extremes.mjs` pins the real backend endpoints.

## Zoom tracking reads the current global transform

Pixi refreshes `worldTransform` during render traversal, so a prerender listener can observe the previous frame after its parent scale changes. `HeatmapLayer` reads parented transforms through `getGlobalTransform()` before deriving zoom, which synchronizes the effective radius and re-splat on the first rendered frame. The default aggregation cell follows `effectiveRadius / 4`; its zoom rebuild runs at 16 ms frame cadence. Worker backpressure leaves the current request immutable while the layer retains the desired cell size. A complete continuous result with matching generation and source identity can replace the render master as an intermediate LOD during that wait. Append results retain strict configuration matching. The matching configuration result completes synchronization and installs the final snapshot calibration. `scripts/check-playground-continuous-aggregation.mjs` drives a 16 ms wheel stream and verifies final-frame convergence before the settled window.

Holding the previous accumulation texture through a continuous zoom scales its old kernel with the viewport. The replacement frame then restores the screen-stable kernel and can create a large luminance pulse. The 16,385-point Playground fixture measured `0.3612` for this transition. Re-splatting the complete master at the live radius reduces the measured pulse to `0.0334` while preserving immutable worker identity. `scripts/check-playground-zoom-flicker.mjs` reads adjacent WebGL frames around the public wheel gesture and enforces a `0.04` pulse budget.

Auto zoom derives one scalar from the transformed local x-axis. Uniform scale plus rotation preserves circular kernels and matches pixi-viewport. Non-uniform scale and skew require anisotropic radius support for screen-space circularity; current compensation follows that x-axis scalar.

## Radius-following centroid bins jump at cell boundaries

Hard centroid bins map each point through `floor(position / cellSize)`. A continuously changing cell size can split or merge many bins in one frame, moving their weighted centroids discretely. The visual regression fixture crosses one shared boundary by changing zoom from `0.99999` to `1.0`; the hard source changed from 190 to 380 splats and produced a `0.7086` frame residual.

Radius-following datasets up to 12,000 active points retain raw splats throughout zoom and use the direct staging path. A count smoothstep from 12,000 to 20,000 supplies a minimum raw component while larger datasets use bilinear weights over four surrounding grid nodes. Occupied-node compression supplies the second transition signal. Raw and grid components below 1% are omitted, so the transition avoids a full-source instance jump at the first nonzero raw contribution. Generation-stamped dense grids cover bounded pixel worlds; a full-coordinate sparse hash keeps aggregation active when outliers exceed those bounds. Results report their effective strategy, and an effective raw snapshot is reused through later zoom changes.

A full-bounds theoretical ratio made the clustered 149,994-point viewport source enter the raw blend while its occupied grid still compressed strongly; reverse zoom then crossed between fields with very different half-float peaks. Occupied-node blending and same-source intermediate LODs keep aggregate luminance continuous, yet repeated rapid reversals expose timing-dependent spatial fields: the same viewport scale reached a `0.1242` sampled pixel residual across cycles. A 10% post-gesture cell-size step produced `0.1418` spatial residual for the continuous grid and `0.1392` for weighted centroids. Worker completion timing therefore remains visible when a wide-range interactive camera repeatedly changes radius-following aggregation grids.

The public pixi-viewport demo uses `aggregation: false` with fixed resolution `1`, preserving one exact 149,994-point representation across its full camera gesture. A pre-commit six-cycle run let adaptive resolution step from `1` to `0.85` and raised same-scale residual to `0.0434`; the fixed scale removes that representation switch. `scripts/check-viewport-zoom-flicker.mjs` drives six consecutive 14-frame zoom-in/zoom-out cycles through the public wheel plugin, compares every repeated scale in pixel space, enforces a `0.02` residual budget, and requires one resolution scale. The direct demo path measures `0` repeated-scale and settling residual, keeps at least 5,171 sampled pixels active, and returns exactly to its baseline field. Playground and real-world demos retain aggregation and Worker coverage. The reverted `f42f8d4` dual-texture experiment displayed adjacent aggregation grids together for 80 ms and amplified the movement as ghosted contours. `scripts/check-zoom-visual-stability.mjs` decodes `extract.base64()` through a 2D canvas; the small-data path matches raw rendering with `0` reference error and `0` transition residual on WebGL and WebGPU. `scripts/check-playground-continuous-aggregation.mjs` verifies stable source identity at 12,247 points and the frame-cadenced Worker path at 50,000 points.

The NYC viewport source places about one quarter of its visible heat pixels in the default gradient's yellow-to-red tail at fit and minimum zoom (`25.48%` and `25.46%`). The half-float target stores a true red-channel maximum of `129` while its calibrated domain encodes to `128`; a broad Manhattan region also lands on `128`, creating the flat red plateau. Power-of-two accumulation scales from `0.125` through `4` preserve the normalized field, and palette-only trials move the plateau between colors.

The viewport example requests `rgba32float` through `accumulationPrecision: "high"`. WebGL requires `EXT_float_blend` and `OES_texture_float_linear`; WebGPU requires `float32-blendable` and `float32-filterable`. The float32 estimator measures this source near `18,879`. A root-style nonlinear LUT (`0.004` blue, `0.016` cyan, `0.178` yellow) plus `minOpacity: 0.12` keeps low-density context visible while preserving peak detail. `scripts/check-viewport-min-zoom-colors.mjs` covers both backends, requires `rgba32float`, keeps at least eight red pixels, caps red share at `3%`, and requires at least 20 quantized color buckets. Current minimum-zoom red share measures `1.82%` on WebGL and `2.04%` on WebGPU. The six-cycle rapid-zoom regression retains zero repeated-scale and settling residual.

Extreme zoom-out can expand the effective local radius and its derived aggregation cell until separate regions merge. Configure `minZoom` to cap that growth; `maxZoom` provides the matching upper bound for zoom-in. The clamp applies to the heatmap's effective zoom, while the viewport keeps its own visual scale range.

## Target resize switches on a populated replacement frame

`_resizeTargets()` binds a freshly created accumulation texture to the colorize mesh. An aggregation replacement may still be preparing its master splat buffers at that moment. Adaptive scaling and public `resize()` keep the populated target bound through the wait, then create and fill the resized target during the completed replacement frame. `tests/worker-integration.test.ts` pins the target identity across the wait and its switch on the full-splat render.

## rgba16float fractional additions plateau at binary16 precision steps

Binary16 spacing grows with magnitude. On the 12,247-point Playground raw source, every instance reaches the GPU while the accumulation texture plateaus at `G = 2048` and `R ≈ 1030`; the mathematical R peak grows from `4947` at fit zoom to `8269` at minimum zoom. Normalizing against the mathematical value removes the red endpoint even though the stored field remains populated. Format-aware auto-intensity models the candidate pixel neighborhoods in source order and maps the LUT to the stored peak. This keeps the stable raw splat source and its zero transition residual through the zoom gesture.

## rgba16float accumulation uses a finite safety scale

The half-float RT represents finite values through `65,504`. `HeatmapLayer` derives a power-of-two scale from the current snapshot's total positive weight and keeps its upper bound at `32,752`. The splat shader multiplies every contribution by that scale, and colorization multiplies the normalization domain by the same value. Legal Float32 point weights and aggregated cells therefore remain finite. `tests/auto-zoom.test.ts` pins a `70,000`-weight point.

## rgba8unorm fallback models per-add quantization

Eight-bit accumulation quantizes after each blend. A mathematical auto max of `1,000` previously produced a per-point scale of `0.001`, below one `1/255` step, so repeated weight-1 splats could remain zero. The fallback now gives the smallest positive snapshot contribution more than one quantization step, simulates every quantized/clamped addition, and normalizes against that represented peak. High dynamic ranges saturate into a visible degraded field. `tests/aggregate.test.ts` and `tests/auto-zoom.test.ts` pin 1,000 coincident contributions.

## `setPoints()` every frame starves worker aggregation

`setPoints` bumps source identity and aggregation generation; a worker result always lands at least one frame after submission, so per-frame replacement makes every result stale and leaves the field empty. Synchronous per-frame snapshots use `worker: false`. Worker-backed replacement feeds leave a delivery window between snapshots; the Earth demo uses a 100 ms interval for its ~5k active cells. Append-only streams use `addPoint`, which retains source identity and extends desired coverage.

## Earth stress-demo clarity depends on a 4 px screen-stable kernel

`HeatmapLayer` tracks its world transform and keeps the configured radius in screen pixels through viewport zoom. A 7 px radius joins nearby city corridors into broad light masses at the full-world view. The Earth stress demo uses 4 px to preserve continuous corridors and distinct city hubs; 3 px begins to expose the 0.5° aggregation cells. Verify the visual balance at the full-world view and around 9× zoom.

## Manual view anchors live in parent coordinates

`zoomTo` / `zoomBy` and `rotateTo` / `rotateBy` preserve the local point beneath an anchor expressed in the layer parent's coordinates. A layer attached directly to `app.stage` therefore accepts canvas coordinates. Nested scenes convert pointer coordinates through the parent before calling the helper. `setZoom` controls kernel compensation; the view helpers control Pixi position, scale, and rotation.

## Toolchain traps

- pnpm 11: `onlyBuiltDependencies` was replaced by `allowBuilds` (map form) in `pnpm-workspace.yaml`; the old key is silently ignored and every `pnpm run` dies in the pre-run deps check with `ERR_PNPM_IGNORED_BUILDS`.
- tsdown + TypeScript 7: default dts generation calls the tsc programmatic API, which TS 7 doesn't have → `dts: { oxc: true }` required.
- oxfmt rewrites type syntax (`(() => void) | null` → `() => void | null`, collapses `;` in inline object types) — use named type aliases in positions it mangles.

## Twoslash in Nuxt docs

- `twoslashOptions.compilerOptions.lib` does **not** accept tsconfig-style short names (`'dom'`, `'esnext'`) — @typescript/vfs cannot map them to `lib.*.d.ts` files and every DOM global errors with TS 2584. Either omit `lib` (TS implies esnext+dom from `target`) or use full filenames (`'lib.dom.d.ts'`).
- twoslash needs the classic TypeScript compiler API — pin `typescript@^5` in the docs workspace; the repo root uses TS 7, which has no programmatic API (same reason tsdown needs `dts: { oxc: true }`).
- Highlighting must stay server-only: `CodeBlock.vue` dynamically imports `docs/utils/highlighter.ts` behind `import.meta.server` inside `useAsyncData`, so the TS compiler and node_modules resolution never ship to the client; results ride the Nuxt payload.
- Code samples that are fragments need a hidden prelude terminated by `// ---cut---` (type-checked, not displayed), or twoslash strict mode throws on undefined identifiers and Nuxt serializes the failure as a `NuxtError` payload entry — the block then renders empty after hydration.
- Switching the docs app from `ssr: false` to `ssr: true` surfaced a hydration mismatch in `ThemeToggle` (server cannot know the client color preference) — the icon is wrapped in `<ClientOnly>`.
- The twoslash hover popup is pure-CSS (`style-rich.css`, `transform: translateY(1.1em)` = always downward) and the project additionally `display:none`s it until hover (opacity-hidden popups still expand the pre's scroll area). Collision detection therefore can't be CSS: `CodeBlock.vue` measures on `mouseover` (the read forces layout with hover styles already applied, so the flip lands before paint), flips via `.twoslash-popup-above` when the popup doesn't fit below and the space above is larger, and caps `maxHeight` + `overflow-y: auto` when it doesn't fully fit above either. Verify with `node scripts/check-twoslash-flip.mjs` (dev server must run; hover simulation needs `scrollIntoView({ behavior: 'instant' })` because the docs set `scroll-behavior: smooth`).

## Docs production builds require the workspace library artifact

`docs` consumes the root package through `pixi-heatmap: workspace:*`, while the package exports resolve to the gitignored `dist/` directory. A clean CI or Vercel checkout therefore needs the root `tsdown` build before Nuxt resolves the client-side dynamic import. Keep the docs build script ordered as `pnpm --dir .. build && nuxt build` so every production docs build bootstraps the library artifact itself.

## Canvas under overlays: positioned beats static

A Pixi canvas appended to a container starts with `position: static`, so absolutely positioned siblings can cover the field. `RealWorldDemo` gives the map backdrop `z-index: 0`, the absolute Pixi canvas `z-index: 10`, and status overlays `z-index: 20`. The visual host clips overflow so a scaled backdrop stays inside the map region. Its centered view presets apply the same CSS scale to the backdrop and Pixi scale to a shared scene container; `minZoom: 0.5` and `maxZoom: 2` then bound kernel compensation while display scale traverses `0.35×` to `3×`. `scripts/check-realworld-example.mjs` verifies stacking, clipping, transform alignment, both clamp edges, and rendered heat pixels.

## Pointer coordinates follow the canvas drawing space

Container border coordinates differ from the canvas content origin, and CSS scaling changes the ratio between client pixels and Pixi screen units. Map pointer coordinates through `app.canvas.getBoundingClientRect()` and multiply each normalized axis by `app.screen.width` or `app.screen.height`. Resize the renderer and heatmap together from one `ResizeObserver` callback. `scripts/check-hero-cursor.mjs` verifies bordered and CSS-scaled homepage states at DPR 2.

## pixi-viewport integration traps (v6.0.3)

- `passiveWheel` **defaults to `true` in v6** (was `false` in v5): the wheel listener is passive, so nothing can `preventDefault()` and the page scrolls/zooms together with the map. Pass `passiveWheel: false` whenever the viewport should own wheel gestures.
- The wheel plugin's `keyToPress` gate tracks **physical** keydown/keyup only. A trackpad pinch arrives as a `ctrlKey` wheel event with no key event at all — it fails the gate, isn't prevented, and the browser performs a **page zoom**. The demo patches the plugin's `wheel()` to let `ctrlKey` events through (`ViewportDemo.client.vue`); combined with `trackpadPinch: true` that also gives ctrl+scroll the smooth pinch path.
- `drag({ mouseButtons: 'middle' })` does **not** block touch panning — `checkButtons` applies the button filter to `pointerType === 'mouse'` only. Safe to combine with mobile `pinch()`.
- `el.innerHTML = ''` on a Vue-rendered container wipes nodes Vue still owns (hint/attribution overlays silently vanish on the next rebuild). Give the pixi canvas its own child mount node and clear only that.
- A rotated viewport's visible tile bounds come from all four screen corners. A top-left/bottom-right pair clips diagonal corners once rotation changes their world-coordinate ordering.
