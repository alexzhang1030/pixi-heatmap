# Changelog

All notable changes to this project are documented here.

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
