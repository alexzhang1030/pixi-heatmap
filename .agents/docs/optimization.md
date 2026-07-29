# Heuristic optimization

`optimization: "auto"` is an opt-in coordinator for the existing precision, normalization, tone mapping, aggregation, Worker, and resolution mechanisms. Its objective is visual stability first, followed by the highest quality that fits the measured frame budget.

## Public contract

```ts
const heatmap = new HeatmapLayer({
  width,
  height,
  minZoom,
  maxZoom,
  optimization: "auto",
})

console.log(heatmap.optimizationProfile)
```

The default mode is `"manual"` and retains the existing option defaults. In auto mode, every explicit `maxIntensity`, `toneMapping`, `accumulationPrecision`, `aggregation`, `resolution`, or `worker` value remains authoritative.

## First heuristic profile

Auto mode supplies `maxIntensity: "auto"`, `toneMapping: "adaptive"`, and `accumulationPrecision: "high"` when those options are omitted. Renderer capability detection still chooses the supported accumulation format.

A bounded camera range of at least 8×, at most 160,000 active points, and a desktop-sized instance chunk selects the `wide-range-quality` profile:

- direct splats;
- fixed full accumulation resolution;
- one representation for the complete replacement dataset.

Other datasets select `adaptive-throughput`:

- radius-following aggregation;
- Worker auto-selection;
- frame-time adaptive resolution.

Replacement datasets re-evaluate the profile. Append streams retain their selected profile for the source lifetime. Explicit options override their individual decision while the remaining decisions stay automatic.

## Dynamic-range visibility

Adaptive tone mapping compares the current rendered peak with the geometric mean of positive source weights. The geometric mean makes one dominant hotspot visible in the ratio while one tiny noise value has limited influence.

The transfer curve keeps zero at zero, the peak at one, and preserves density ordering:

```text
mappedDensity = normalizedDensity ^ exponent
```

Dynamic-range compression begins smoothly at 16× and reaches full strength at 256×. The selected exponent targets `0.06` for the reference weight and stays within `[0.25, 1]`. `toneMapping: "linear"` fixes the exponent at `1`.

## Interaction stability

Auto mode observes the layer's global transform. Pan, zoom, and rotation extend a 200 ms interaction hold. Adaptive resolution collects new evidence after that hold, so a gesture renders through one accumulation scale and later quality changes occur in a stable window.

Configured `minZoom` and `maxZoom` also define the complete auto-normalization radius interval. Up to nine logarithmically spaced peak samples include both bounds and the current radius. Every radius inside that interval uses the stable interpolated trajectory during the gesture and settlement.

## Testing and evidence

- Unit tests cover validation, auto defaults, explicit overrides, profile thresholds, and replacement re-evaluation.
- Layer tests cover the interaction hold around adaptive resolution changes.
- The live Interaction example's pixi-viewport driver reports `{ mode: "auto", strategy: "wide-range-quality", accumulationPrecision: "high", maxIntensity: "auto", toneMapping: "adaptive", aggregation: false, resolution: 1, worker: "auto" }` on WebGL and WebGPU.
- A six-cycle rapid zoom run retains one resolution scale, `0` repeated-scale residual, `0` settling residual, and `0` settled-luma residual.
- A 56-frame one-way wheel gesture reaches the shared camera and heatmap maximum, then retains `0` settling residual and a complete normalization state for 60 frames.
- A synthetic `16,384:1` hotspot-to-weak-point fixture moves from `0/63` visible weak points to `63/63` on WebGL and WebGPU. Weak-point center alpha moves from `0` to `14`, while the hotspot remains at alpha `255`.
- With the public default gradient, minimum-zoom red share measures `0.90%` on WebGL and `0.78%` on WebGPU, inside the existing `3%` budget. The sampled field retains 59 WebGL color buckets and 92 WebGPU color buckets.
- The library build grows from 118.93 kB to 125.44 kB raw and from 27.84 kB to 29.21 kB gzip. The complete coordinator and tone mapping add 6.51 kB raw and 1.37 kB gzip.
- The rapid-zoom readback regression reports p95 frame time at `32.9 ms`, inside its prior `19.7–34.4 ms` run-to-run spread; this script includes pixel readback and serves as a relative guard.

## Direct interaction capacity

`scripts/profile-interactive-capacity.mjs` measures actual value-1 source records through the direct rendering path. Source point count, render point count, and GPU splat count must match. Its mixed camera trace continuously pans while traversing `0.6×` through `6×`; every zoom frame rebuilds the screen-stable kernel field.

On an Apple M1 Pro with a 120 Hz display, the original 524,288-instance chunk measured the following 240-frame mixed traces:

| Points | Backend | Frame p95 | Dropped frames |
| ---: | --- | ---: | ---: |
| 1M | WebGL | 9.1 ms | 0% |
| 1M | WebGPU | 9.1 ms | 0% |
| 1.25M | WebGL | 16.7 ms | 10.06–11.73% |
| 1.25M | WebGPU | 16.6–16.7 ms | 8.94–18.99% |
| 2M | WebGL | 18.2 ms | 62.76% |
| 2M | WebGPU | 17.3 ms | 65.27% |
| 4M | WebGL | 41.3 ms | 97.49% |
| 4M | WebGPU | 40.5 ms | 97.91% |

The same 4M field measured zero dropped frames and 9.2–9.3 ms p95 under pan-only motion on both backends. Camera translation reuses the accumulated texture; zoom changes the local kernel radius and re-splats every source point.

Raising the desktop chunk ceiling to 1,048,576 reduced draw count at the first capacity cliff. Three repeated 1.25M traces measured 6.15–6.70% dropped frames on WebGL and 7.26–9.50% on WebGPU. At 1.5M, the ratios improved from 29.61% to 24.02% on WebGL and from 27.93% to 18.99% on WebGPU. One million points remains the measured native-120 Hz mixed-interaction envelope for this device.

Dynamic mode mutates every source coordinate, calls `setRaw()`, and performs the same mixed camera trace on every frame. The all-positive typed replacement fast path now validates once, uses native `Float32Array.set()` for the complete copy, and fills birth frames in bulk. Unit weights also skip redundant logarithms. The public validation and atomic replacement contract stays unchanged.

| Dynamic points | Backend | Typed-copy path | Ingest median | Frame p95 | Dropped frames |
| ---: | --- | --- | ---: | ---: | ---: |
| 500k | WebGL | optimized | 4.3 ms | 8.8 ms | 0.42% |
| 500k | WebGPU | optimized | 4.4 ms | 8.5 ms | 0.84% |
| 1M | WebGL | scalar copy | 9.4 ms | 17.4 ms | 51.46% |
| 1M | WebGL | optimized, two runs | 8.5–8.6 ms | 16.8 ms | 37.66–39.75% |
| 1M | WebGPU | scalar copy | 14.3 ms | 25.5 ms | 100% |
| 1M | WebGPU | optimized, two runs | 8.6–8.8 ms | 17.2–17.4 ms | 86.61–90.38% |

At 750k dynamic points, WebGL measured 5.44% dropped frames and WebGPU measured 42.26%. The measured native-120 Hz dynamic envelope is 500k on this device. WebGPU spends an additional 2.4 ms at 500k and 4.7–4.8 ms at 1M in `HeatmapLayer.update()` because Pixi submits the vertex upload through `queue.writeBuffer`; WebGL defers its upload into the draw.

## Boundaries

- Always: keep decisions deterministic from public options, active point count, instance chunk size, transform activity, and frame-time samples.
- Review gate: any new heuristic signal or threshold requires measured browser evidence and an updated regression.
- Protected: explicit option values, gradient semantics, point values, and source ordering remain application-owned.

## Success criteria

1. The Interaction example reaches the same high-precision direct profile through `optimization: "auto"`.
2. Six rapid zoom round trips keep one accumulation resolution and zero repeated-scale residual.
3. WebGL and WebGPU minimum-zoom red share stays within the existing 3% budget.
4. Existing manual-mode tests preserve their behavior.
5. A dominant hotspot keeps at least 90% of the synthetic weak points visible on both GPU backends.

## Extreme co-visible field

`pointStorage: "aggregate"` serves fields whose logical contribution count exceeds practical source and instance storage. Every input record enters a fixed Cloud-in-Cell grid. A record with weight `k` has the same summed-density effect as `k` coincident unit points, so weighted representatives preserve the selected 1M–100B contribution total in one simultaneous field. The grid retains work proportional to fixed layer bounds and cell size.

The docs fixture uses 720×380 bounds, cell size 2, 250,000 representatives per batch, and a sixteen-batch preparation ceiling. The 100B Static field processes 4M representatives, carries total weight 100B, retains 20,838 splat nodes, and holds 3.84 MiB of persistent CPU data and scratch. Dynamic mode replaces one 100B-weight field from 250,000 moving representatives each frame.

### CPU ingestion optimization

Measurements run on an Apple M1 Pro with 10 CPU cores, 16 GPU cores, 32 GB memory, and local headless Chrome. `scripts/profile-persistent-grid.ts 1000000 2 12` uses one million deterministic records.

| Implementation | Add median | Flush median | Throughput | Retained CPU |
| --- | ---: | ---: | ---: | ---: |
| Direct writes into the master grid with repeated encoding checks | 63.20 ms | 0.46 ms | 15.82M records/s | 2.98 MiB |
| Removed the redundant per-node `Math.fround` range check | 60.10 ms | 0.46 ms | 16.64M records/s | 2.98 MiB |
| Transactional batch grid plus occupied-node merge | 26.10 ms | 0.26 ms | 38.32M records/s | 3.84 MiB |
| Typed-input validation reuses prior Float32 encoding | 16.95 ms | 0.25 ms | 58.94M records/s | 3.84 MiB |

The transactional path is retained. It validates and accumulates in one source pass, then merges about 18k occupied nodes into the Float64 master. `Float32Array` inputs reuse their completed encoding and check finiteness directly, saving three `Math.fround` calls per record. Two consecutive twelve-sample runs measured 16.92 ms and 16.97 ms medians. The current path cuts the original median by 73.2% and keeps rejected batches atomic. The extra 0.86 MiB is fixed by grid capacity.

Cell size 8 measured 23.97 ms at the same input size. Its modest CPU gain accompanies a 4× coarser spatial grid, so cell size remains a quality control chosen by the application.

### Backend upload and queue profile

`scripts/profile-flow-backends.mjs <backend> 5 1000000 <scenario>` separates CPU input, layer submission, accumulation completion, display submission, and display completion. The aggregate scenario appends one million deterministic records per sample.

| Scenario | Backend | Input median | Update submit | Explicit queue waits | Total |
| --- | --- | ---: | ---: | ---: | ---: |
| retained replacement | WebGL | 14.50 ms | 1.00 ms | 0.00 ms | 15.70 ms |
| retained replacement | WebGPU | 9.70 ms | 4.80 ms | 18.80 ms | 37.90 ms |
| persistent aggregate append | WebGL | 17.20 ms | 1.10 ms | 0.00 ms | 18.40 ms |
| persistent aggregate append | WebGPU | 18.50 ms | 1.20 ms | 13.30 ms | 33.30 ms |

Pixi's WebGPU buffer system calls `queue.writeBuffer` during `Buffer.update`, so the retained million-record replacement submits a 12 MB upload inside `HeatmapLayer.update()`. WebGL uploads during the later draw. Persistent storage submits retained nodes and reduces the measured WebGPU update phase from 4.80 ms to 1.20 ms. The explicit `onSubmittedWorkDone()` waits also include WebGPU queue scheduling and display pacing; ticker performance is measured separately. The seven-sample aggregate WebGPU total spans 29.50–40.70 ms while its input and update medians stay at 18.50 ms and 1.20 ms.

Two consecutive user-facing 100B Dynamic regressions report 117–120 FPS with 3.77–3.82 ms update on WebGL and 115–120 FPS with 4.32–4.34 ms update on WebGPU in this environment. Static 100B settles to an unchanged canvas on both backends and prepares at 25.82–27.06M representatives/s. `scripts/check-flow-stress.mjs` also pins contribution weight, representative count, retained nodes, aggregate bytes, field population, motion, responsive controls, and the actual selected backend.

### Review gates

- Keep all target labels tied to simultaneous `totalWeight`.
- Show representative and retained-node counts beside logical contributions.
- Keep persistent storage memory bounded by dimensions and cell size.
- Run Static and Dynamic 100B browser regressions on WebGL and WebGPU after changes to input, buffers, accumulation, or docs benchmark code.
- Re-run both profiler scripts and record measured deltas before retaining another performance optimization.
