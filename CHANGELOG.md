# Changelog

All notable changes to this project are documented here.

## [Unreleased]

### Fixed

- Radius-derived aggregation now cross-fades accumulation levels over 80 ms during continuous wheel zoom and converges to the latest cell size on WebGL and WebGPU.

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
