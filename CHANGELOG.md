# Changelog

All notable changes to this project are documented here.

## [Unreleased]

## [0.5.0] - 2026-12-06

### Changed

- The package export now publishes `HeatmapLayer` and its option/profile types. Aggregation helpers, `PointStore`, gradient builders, `AdaptiveResolution`, and `ColorizeFilter` are no longer public.
- Duplicate `accumulationScale` was removed; `currentResolution` is the resolution getter and always returns a number.

### Removed

- `aggregationMode` (sum was already the only field semantics).
- `ColorizeFilter` (the layer displays through `ColorizeMesh`).
- Retired `lab.html` playground and unwired debug/probe scripts.

### Fixed

- Use PixiJS’s native WebGPU pipeline format handling from 8.20 onward; retain the existing compatibility shim for older PixiJS versions.

### Security

- Update the docs and test toolchain and pin patched transitive dependencies without relaxing the dependency audit.

### Tests

- Check transparency, the hotspot endpoint, and weak-point visibility in both tone modes independently on WebGL and WebGPU.

## [0.4.1] - 2026-08-10

### Fixed

- Bounded auto-intensity now evaluates calibrated sources with up to 1,024 splats directly during zoom and preserves the prior domain until replacement or append calibration settles, removing stale-floor jumps.
- Browser regression probes now share a Node 26-aware console filter for the `localStorage` `ExperimentalWarning` while preserving application console errors and page errors.
- The Interaction palette preview now uses a non-repeating border-box gradient, removing the wrapped red pixel at its left edge and filling its rounded right cap.

### Security

- Updated the test and documentation build graph to patched Nuxt, Undici, brace-expansion, Nanoid, and PostCSS releases.

## [0.4.0] - 2026-07-30

### Added

- Opt-in `optimization: "auto"` coordinates precision, normalization, tone mapping, aggregation, Worker use, and resolution while explicit option values remain authoritative.
- Adaptive tone mapping lifts valid weak density under dominant hotspots and exposes its selected exponent through `optimizationProfile`.
- Bulk `addPoints()` accepts object arrays and interleaved typed batches.
- `setRawTrusted()` borrows caller-validated positive-weight snapshots with precomputed statistics for O(1) streaming ingestion.
- `pointStorage: "aggregate"` folds append batches into a fixed Cloud-in-Cell field with bounded retained memory, plus public point, weight, render-node, and storage metrics.
- `webgpuDensity` selects automatic, instanced-raster, or tiled-compute density generation for direct WebGPU fields.
- `densityEngine` and `webgpuGatherStats` expose the completed field engine plus WebGPU compute dispatch, fallback, grid, and capability diagnostics.

### Changed

- Radius-following aggregation now keeps up to 12,000 active points on the direct raw path and eases into the continuous representation through 20,000 points.
- Incremental aggregation rebases after 500 ms of input idle, 32 append batches, a 5% tail of at least 1,024 points, or a five-second maximum interval.

### Fixed

- Zero-weight points now leave strategy selection, aggregation output, and rendered density unchanged.
- Point coordinates, weights, aggregate totals, and centroid outputs now reject values that overflow Float32 storage.
- Spatial hash cell keys now retain full numeric coordinates beyond the signed 32-bit range.
- Continuous aggregation now uses a sparse node path for outliers and wide coordinate domains, reports its effective strategy, and reuses effective raw snapshots across zoom changes.
- Continuous raw/grid transition components below 1% are omitted, removing the full-source instance jump at the edge of the blend.
- Auto-intensity samples now carry full render-snapshot identity, keeping zoom intermediates transient and recalibrating after adaptive-resolution or accumulation-format changes.
- Confirmed final auto-intensity samples now seed a source-scoped zoom trajectory, preserving normalization continuity across same-source aggregation LOD keys.
- Bounded auto-intensity now calibrates the complete `minZoom`/`maxZoom` radius interval and uses its interpolation through gesture settlement, removing the extreme zoom color pulse.
- Float16 accumulation now applies a power-of-two safety scale, keeping legal high-weight inputs finite.
- The rgba8 fallback now models per-add quantization and scales the smallest positive snapshot contribution above one 8-bit step.
- Continuous aggregation now rejects non-finite Float32 output coordinates and weights.

### Performance

- Radius-following raw snapshots bypass worker transfer and aggregation copies.
- Generation-stamped dense grids and occupied-index scans keep continuous work proportional to source points plus occupied nodes.
- Full aggregation workers now return the selected radius calibration set, removing the corresponding estimator scans from frame-boundary result application.
- Zoom replacement workers now calibrate only the current radius, reducing intermediate LOD latency during rapid viewport gestures.
- Aggregate ingestion validates and accumulates each batch in one source pass, reuses completed typed-array encoding checks, then merges occupied nodes into the persistent field. The million-record CPU median moves from about 63 ms to 17 ms in the persistent-grid benchmark fixture.
- Desktop instance chunks now hold 1,048,576 splats, keeping one million direct points in one accumulation draw.
- Typed replacement uses a native bulk copy for all-positive Float32 batches and skips unit-weight logarithms. The corrected 8 px reference probe reaches 300k dynamic points at native 120 Hz on WebGL and WebGPU.
- WebGPU dirty ranges now upload through a four-slot mapped staging ring directly from the retained point source. The one-million-point replacement update moves from about 4.8 ms to 0.6 ms median; repeated 180-frame probes keep 179–180 uploads on the ring with zero or one queue fallback.
- The one-million-point WebGPU trusted replacement probe measures 0.00 ms median / 0.10 ms p95 ingestion and 0.60 ms median / 1.00 ms p95 for ingestion plus layer update.
- High-cardinality direct WebGPU fields now use a tiled Cloud-in-Cell compute path with workgroup-local hotspot reduction and shared-memory convolution. The one-million-point mixed interaction trace measures about 9.2 ms p95 on an Apple M1 Pro.
- Single-channel `r16float` and `r32float` accumulation targets reduce density-target memory and bandwidth while preserving the colorization contract.

### Documentation

- The docs page now centers on one Interaction example with selectable Manual and pixi-viewport camera drivers and complete source for each path.
- Both Interaction driver source blocks now enable Twoslash type hovers, with browser coverage for the active pixi-viewport block.
- The Interaction example starts from the public default gradient and provides live color-stop editing, OKLCH-based random palettes, and one-click default restoration.
- The Interaction heatmap and both camera drivers now share the complete `0.6×` through `80×` fit-scale range, with a one-way maximum-zoom settlement regression.
- The Aggregate capacity benchmark feeds every value-1 record through `addPoints()`, exposes 1M, 100M, and 1B live targets, and reports preparation throughput, ETA, retained nodes, and post-build camera performance.
- Repeatable CLI profilers cover up to 16M direct splats and 1B actual aggregate records.
- WebGPU demos now request a high-performance adapter with all supported float32 features through one shared initializer; the capacity benchmark exposes the actual renderer, paints a populated first frame before visibility throttling, and recovers through a visible WebGL fallback.
- Playground, Real-world data, and Earth examples and their dedicated assets and probes have been removed.

## [0.3.0] - 2026-07-28

### Changed

- Point coordinates now require finite numbers; point values and raw weights require finite, non-negative numbers.
- Performance documentation now separates Playground steady state from the 500k direct-path draw check and reports render-target memory by area scale.

### Removed

- Removed `aggregationMode: "mean"` because its accumulated denominator did not represent point count. Migrate by removing the option or setting `aggregationMode: "sum"`; overlapping values retain summed-density semantics.

### Fixed

- Worker aggregation now tracks desired and covered source ranges, resubmitting tails appended during an in-flight full job.
- Worker requests now capture immutable generation, source, configuration, bounds, and range metadata at submission; completion and frame-boundary application both validate that identity.
- Worker result-id mismatches now trigger the synchronous fallback path.
- Incremental centroid batches now settle through a full 75 ms trailing rebase, making the settled field independent of append batch boundaries.
- Public resize now keeps the populated accumulation target visible until the replacement field can populate the resized target.
- Fixed-cell aggregation now reuses its source when only the render radius changes.
- Auto-intensity now preserves sub-unit peaks.
- Browser pixel verification now waits for replacement identity on backend changes and for a populated accumulation target before readback.
- Radius-derived aggregation now refreshes at frame cadence during continuous wheel zoom and converges on the final gesture frame.
- Radius-following aggregation now keeps datasets up to 16,384 points on raw splats and uses continuous bilinear grid weights for larger datasets, removing centroid jumps from Playground zoom.
- Continuous aggregation now bases raw blending on occupied grid nodes, preserving compression for clustered viewport data.
- Same-source complete aggregation results now serve as render-only intermediate LODs during rapid viewport zoom while final synchronization retains strict configuration identity.
- Zoom aggregation now re-splats the last complete master at the current radius while a worker replacement runs, preventing the end-of-gesture luminance drop.
- Auto-intensity now pre-calibrates in both zoom directions and eases refined float-target corrections over 120 ms.
- Auto-intensity now models `rgba16float` blend precision at candidate pixel neighborhoods, keeping dense raw fields normalized to their rendered peak through extreme zoom.
- WebGPU startup now reports a clear compatibility error when PixiJS changes the private renderer shape required by the target-format shim.

### Performance

- Direct append frames now upload only staging ranges and synchronize master instance buffers on the next full rebuild.
- Worker aggregation now compacts one transferable buffer in place, using one input-sized buffer for raw/centroid jobs and one double-capacity buffer for continuous jobs.
- Worker transfer-buffer retention now uses best-fit reuse with a 64 MiB total cap.
- Hash aggregation now omits one unused table-sized float array.
- Splat shaders now discard fragments outside the circular kernel.

## [0.2.0] - 2026-07-27

### Added

- `minZoom` and `maxZoom` bounds for effective kernel compensation and radius-derived aggregation.
- Homepage cursor alignment regression coverage for bordered, DPR-scaled, and CSS-scaled canvases.
- npm trusted publishing through the tagged GitHub Actions release workflow.

### Fixed

- Stable aggregation and auto-intensity calibration across viewport zoom, including cached round trips and bounded peak prediction.
- Continuous color while zoom aggregation and adaptive-resolution replacements settle.
- Homepage cursor mapping across canvas borders, CSS scaling, and synchronized resize.
- Clean documentation builds now compile the workspace package before Nuxt resolves it.

## [0.1.0] - 2026-07-27

### Added

- WebGL and WebGPU heatmap rendering for PixiJS v8 through one API.
- Static, streaming, decay, aggregation, adaptive-resolution, and worker modes.
- Anchored `move`, `zoom`, and `rotate` methods for manual view controls.
- Runtime opacity, radius, gradient, intensity, and data updates.
- Interactive documentation with benchmark, Earth, viewport, and trail demos.

### Performance

- Dense point aggregation with bounded buffers and transferable worker batches.
- Geometric instance buffers, dirty-range uploads, and reusable bulk-data buffers.
- Driver-safe draw batching with desktop and iOS instance ceilings.

### Fixed

- Heatmap state preservation across renderer rebuilds.
- Lifecycle cleanup and stale asynchronous worker results.
- Heatmap alignment while zooming and rotating world-space views.
