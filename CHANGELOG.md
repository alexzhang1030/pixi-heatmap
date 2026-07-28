# Changelog

All notable changes to this project are documented here.

## [Unreleased]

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
