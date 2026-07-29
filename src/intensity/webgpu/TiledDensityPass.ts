import { RendererType } from "pixi.js"

import type { Renderer, RenderTexture, TextureSource } from "pixi.js"

export type WebgpuGatherFormat = "r16float" | "r32float"

export interface WebgpuGatherPlanInput {
  pointCount: number
  width: number
  height: number
  resolution: number
  radius: number
  format: WebgpuGatherFormat
}

export interface WebgpuGatherLimits {
  maxBufferSize: number
  maxStorageBufferBindingSize: number
  maxComputeWorkgroupsPerDimension: number
  maxComputeInvocationsPerWorkgroup: number
  maxComputeWorkgroupSizeX: number
  maxComputeWorkgroupSizeY: number
  maxComputeWorkgroupStorageSize: number
}

export interface WebgpuGatherPlan {
  pointCount: number
  targetWidth: number
  targetHeight: number
  radius: number
  resolution: number
  weightScale: number
  cellSize: number
  originX: number
  originY: number
  gridWidth: number
  gridHeight: number
  gridCellCount: number
  paddingPixels: number
  pointBytes: number
  gridBytes: number
  outputBytes: number
  outputBytesPerRow: number
  outputWordsPerRow: number
  binWorkgroups: number
  gatherWorkgroupsX: number
  gatherWorkgroupsY: number
  format: WebgpuGatherFormat
}

export interface WebgpuGatherPlanResult {
  plan: WebgpuGatherPlan | null
  reason: string | null
}

export interface WebgpuGatherStats {
  dispatches: number
  fallbacks: number
  pointCount: number
  pixelCount: number
  gridCellCount: number
  cellSize: number
  lastFallbackReason: string | null
  disabledReason: string | null
}

export interface WebgpuGatherRenderOptions {
  renderer: Renderer
  target: RenderTexture
  pointBuffer: GPUBuffer
  pointCount: number
  width: number
  height: number
  resolution: number
  radius: number
  format: WebgpuGatherFormat
  weightScale: number
}

interface WebgpuRendererLike {
  type: RendererType
  gpu: { device: GPUDevice }
  texture: {
    getGpuSource(source: TextureSource): GPUTexture
  }
}

interface SizedGpuBuffer {
  buffer: GPUBuffer
  capacity: number
}

const BIN_WORKGROUP_SIZE = 256
const BIN_HASH_SIZE = 256
const BIN_HASH_MAX_PROBES = 8
const GATHER_WORKGROUP_WIDTH = 16
const GATHER_WORKGROUP_HEIGHT = 16
const OUTPUT_TILE_WIDTH = GATHER_WORKGROUP_WIDTH * 2
const OUTPUT_TILE_HEIGHT = GATHER_WORKGROUP_HEIGHT
const MAX_GATHER_RADIUS_PIXELS = 16
const MIN_GATHER_RADIUS_PIXELS = 1.25
const SHARED_GRID_WIDTH = OUTPUT_TILE_WIDTH + MAX_GATHER_RADIUS_PIXELS * 2
const SHARED_GRID_HEIGHT = OUTPUT_TILE_HEIGHT + MAX_GATHER_RADIUS_PIXELS * 2
const SHARED_GRID_SIZE = SHARED_GRID_WIDTH * SHARED_GRID_HEIGHT
const WORKGROUP_STORAGE_BYTES =
  SHARED_GRID_SIZE * Float32Array.BYTES_PER_ELEMENT +
  BIN_HASH_SIZE * Uint32Array.BYTES_PER_ELEMENT * 2 +
  Int32Array.BYTES_PER_ELEMENT * 2 +
  Uint32Array.BYTES_PER_ELEMENT
const COPY_BYTES_PER_ROW_ALIGNMENT = 256
const GPU_SHADER_STAGE_COMPUTE = 0x4
const GPU_BUFFER_USAGE_COPY_SRC = 0x4
const GPU_BUFFER_USAGE_COPY_DST = 0x8
const GPU_BUFFER_USAGE_UNIFORM = 0x40
const GPU_BUFFER_USAGE_STORAGE = 0x80
const PARAMETER_BUFFER_BYTES = 64
const FLOATS_PER_POINT = 3
const BYTES_PER_POINT = FLOATS_PER_POINT * Float32Array.BYTES_PER_ELEMENT

/**
 * The tiled density pass follows the official WebGPU storage/copy contracts:
 * https://gpuweb.github.io/gpuweb/#buffer-usage
 * https://gpuweb.github.io/gpuweb/#dom-gpucommandencoder-copybuffertotexture
 *
 * The half-float output uses WGSL's correctly rounded `pack2x16float`:
 * https://gpuweb.github.io/gpuweb/wgsl/#pack-builtin-functions
 */
const GATHER_WGSL = /* wgsl */ `
struct GatherParameters {
    world: vec4<f32>,
    grid: vec4<f32>,
    counts: vec4<u32>,
    outputSize: vec4<u32>,
}

struct FloatBuffer {
    values: array<f32>,
}

struct AtomicBuffer {
    values: array<atomic<u32>>,
}

struct UintBuffer {
    values: array<u32>,
}

@group(0) @binding(0) var<uniform> params: GatherParameters;
@group(0) @binding(1) var<storage, read> points: FloatBuffer;
@group(0) @binding(2) var<storage, read_write> densityGrid: AtomicBuffer;
@group(0) @binding(3) var<storage, read_write> output: UintBuffer;

var<workgroup> binKeys: array<atomic<u32>, ${BIN_HASH_SIZE}>;
var<workgroup> binValues: array<atomic<u32>, ${BIN_HASH_SIZE}>;
var<workgroup> binUniformBase: array<i32, 2>;
var<workgroup> binUniform: atomic<u32>;
var<workgroup> sharedDensity: array<f32, ${SHARED_GRID_SIZE}>;

fn atomicAddStorageFloat(
    destination: ptr<storage, atomic<u32>, read_write>,
    value: f32,
) {
    if (value <= 0.0) {
        return;
    }

    var previous = atomicLoad(destination);

    loop {
        let sum = bitcast<f32>(previous) + value;
        let exchanged = atomicCompareExchangeWeak(
            destination,
            previous,
            bitcast<u32>(sum),
        );

        if (exchanged.exchanged) {
            return;
        }

        previous = exchanged.old_value;
    }
}

fn atomicAddWorkgroupFloat(
    destination: ptr<workgroup, atomic<u32>>,
    value: f32,
) {
    if (value <= 0.0) {
        return;
    }

    var previous = atomicLoad(destination);

    loop {
        let sum = bitcast<f32>(previous) + value;
        let exchanged = atomicCompareExchangeWeak(
            destination,
            previous,
            bitcast<u32>(sum),
        );

        if (exchanged.exchanged) {
            return;
        }

        previous = exchanged.old_value;
    }
}

fn addBinnedDensity(cell: vec2<i32>, value: f32) {
    if (
        value <= 0.0 ||
        cell.x < 0 ||
        cell.y < 0 ||
        cell.x >= i32(params.counts.y) ||
        cell.y >= i32(params.counts.z)
    ) {
        return;
    }

    let emptyKey = 0xffffffffu;
    let cellIndex = u32(cell.y) * params.counts.y + u32(cell.x);
    var slot = (cellIndex * 2654435761u) & ${BIN_HASH_SIZE - 1}u;
    var probe = 0u;

    loop {
        if (probe >= ${BIN_HASH_MAX_PROBES}u) {
            break;
        }

        let key = atomicLoad(&binKeys[slot]);

        if (key == cellIndex) {
            atomicAddWorkgroupFloat(&binValues[slot], value);
            return;
        }

        if (key == emptyKey) {
            let acquired = atomicCompareExchangeWeak(
                &binKeys[slot],
                emptyKey,
                cellIndex,
            );

            if (acquired.exchanged || acquired.old_value == cellIndex) {
                atomicAddWorkgroupFloat(&binValues[slot], value);
                return;
            }
        }

        slot = (slot + 1u) & ${BIN_HASH_SIZE - 1}u;
        probe += 1u;
    }

    atomicAddStorageFloat(&densityGrid.values[cellIndex], value);
}

fn addStorageDensity(cell: vec2<i32>, value: f32) {
    if (
        value <= 0.0 ||
        cell.x < 0 ||
        cell.y < 0 ||
        cell.x >= i32(params.counts.y) ||
        cell.y >= i32(params.counts.z)
    ) {
        return;
    }

    let cellIndex = u32(cell.y) * params.counts.y + u32(cell.x);

    atomicAddStorageFloat(&densityGrid.values[cellIndex], value);
}

@compute @workgroup_size(${BIN_WORKGROUP_SIZE})
fn binPoints(
    @builtin(global_invocation_id) invocation: vec3<u32>,
    @builtin(local_invocation_index) localIndex: u32,
) {
    let emptyKey = 0xffffffffu;

    atomicStore(&binKeys[localIndex], emptyKey);
    atomicStore(&binValues[localIndex], 0u);
    if (localIndex == 0u) {
        atomicStore(&binUniform, 1u);
    }
    workgroupBarrier();

    let index = invocation.x;
    var hasContribution = false;
    var base = vec2<i32>(0);
    var components = vec4<f32>(0.0);

    if (index < params.counts.x) {
        let offset = index * 3u;
        let position = vec2<f32>(
            points.values[offset],
            points.values[offset + 1u],
        );
        let weight = points.values[offset + 2u] * params.grid.x;

        if (weight > 0.0) {
            hasContribution = true;
            let gridPosition =
                position * params.world.z -
                vec2<f32>(0.5) +
                vec2<f32>(f32(params.outputSize.z));
            base = vec2<i32>(floor(gridPosition));
            let fraction = fract(gridPosition);

            components = vec4<f32>(
                weight * (1.0 - fraction.x) * (1.0 - fraction.y),
                weight * fraction.x * (1.0 - fraction.y),
                weight * (1.0 - fraction.x) * fraction.y,
                weight * fraction.x * fraction.y,
            );
        }
    }

    if (localIndex == 0u) {
        binUniformBase[0] = base.x;
        binUniformBase[1] = base.y;
    }
    let componentOffset = localIndex * 4u;

    sharedDensity[componentOffset] = components.x;
    sharedDensity[componentOffset + 1u] = components.y;
    sharedDensity[componentOffset + 2u] = components.z;
    sharedDensity[componentOffset + 3u] = components.w;
    workgroupBarrier();

    let uniformBase = vec2<i32>(binUniformBase[0], binUniformBase[1]);

    if (hasContribution && any(base != uniformBase)) {
        atomicStore(&binUniform, 0u);
    }
    workgroupBarrier();

    var stride = ${BIN_WORKGROUP_SIZE / 2}u;

    loop {
        if (stride == 0u) {
            break;
        }

        if (localIndex < stride) {
            let destination = localIndex * 4u;
            let source = (localIndex + stride) * 4u;

            sharedDensity[destination] += sharedDensity[source];
            sharedDensity[destination + 1u] +=
                sharedDensity[source + 1u];
            sharedDensity[destination + 2u] +=
                sharedDensity[source + 2u];
            sharedDensity[destination + 3u] +=
                sharedDensity[source + 3u];
        }

        workgroupBarrier();
        stride /= 2u;
    }

    let isUniform = atomicLoad(&binUniform) == 1u;

    if (isUniform) {
        if (localIndex == 0u) {
            addStorageDensity(uniformBase, sharedDensity[0]);
            addStorageDensity(
                uniformBase + vec2<i32>(1, 0),
                sharedDensity[1],
            );
            addStorageDensity(
                uniformBase + vec2<i32>(0, 1),
                sharedDensity[2],
            );
            addStorageDensity(
                uniformBase + vec2<i32>(1, 1),
                sharedDensity[3],
            );
        }
    } else if (hasContribution) {
        addBinnedDensity(base, components.x);
        addBinnedDensity(base + vec2<i32>(1, 0), components.y);
        addBinnedDensity(base + vec2<i32>(0, 1), components.z);
        addBinnedDensity(base + vec2<i32>(1, 1), components.w);
    }

    workgroupBarrier();

    let key = atomicLoad(&binKeys[localIndex]);

    if (key != emptyKey) {
        let value = bitcast<f32>(atomicLoad(&binValues[localIndex]));

        atomicAddStorageFloat(&densityGrid.values[key], value);
    }
}

fn loadSharedTile(workgroup: vec3<u32>, localIndex: u32) {
    let outputOrigin = vec2<i32>(
        i32(workgroup.x * ${OUTPUT_TILE_WIDTH}u),
        i32(workgroup.y * ${OUTPUT_TILE_HEIGHT}u),
    );
    let gridOrigin =
        outputOrigin +
        vec2<i32>(i32(params.outputSize.z)) -
        vec2<i32>(${MAX_GATHER_RADIUS_PIXELS});
    var sharedIndex = localIndex;

    loop {
        if (sharedIndex >= ${SHARED_GRID_SIZE}u) {
            break;
        }

        let sharedCell = vec2<i32>(
            i32(sharedIndex % ${SHARED_GRID_WIDTH}u),
            i32(sharedIndex / ${SHARED_GRID_WIDTH}u),
        );
        let gridCell = gridOrigin + sharedCell;
        var value = 0.0;

        if (
            gridCell.x >= 0 &&
            gridCell.y >= 0 &&
            gridCell.x < i32(params.counts.y) &&
            gridCell.y < i32(params.counts.z)
        ) {
            let gridIndex =
                u32(gridCell.y) * params.counts.y + u32(gridCell.x);

            value = bitcast<f32>(atomicLoad(&densityGrid.values[gridIndex]));
        }

        sharedDensity[sharedIndex] = value;
        sharedIndex += ${GATHER_WORKGROUP_WIDTH * GATHER_WORKGROUP_HEIGHT}u;
    }
}

fn densityAtShared(center: vec2<u32>) -> f32 {
    let radius = params.world.w * params.world.z;
    let radiusSquared = radius * radius;
    let extent = i32(ceil(radius));
    var density = 0.0;
    var deltaY = -extent;

    loop {
        if (deltaY > extent) {
            break;
        }

        var deltaX = -extent;

        loop {
            if (deltaX > extent) {
                break;
            }

            let distanceSquared = f32(deltaX * deltaX + deltaY * deltaY);

            if (distanceSquared < radiusSquared) {
                let sharedCell =
                    vec2<i32>(center) + vec2<i32>(deltaX, deltaY);
                let sharedIndex =
                    u32(sharedCell.y) * ${SHARED_GRID_WIDTH}u +
                    u32(sharedCell.x);
                let kernel = 1.0 - distanceSquared / radiusSquared;

                density +=
                    sharedDensity[sharedIndex] *
                    kernel *
                    kernel;
            }

            deltaX += 1;
        }

        deltaY += 1;
    }

    return density;
}

@compute @workgroup_size(${GATHER_WORKGROUP_WIDTH}, ${GATHER_WORKGROUP_HEIGHT})
fn gatherHalf(
    @builtin(workgroup_id) workgroup: vec3<u32>,
    @builtin(local_invocation_id) local: vec3<u32>,
    @builtin(local_invocation_index) localIndex: u32,
) {
    loadSharedTile(workgroup, localIndex);
    workgroupBarrier();

    let firstX = workgroup.x * ${OUTPUT_TILE_WIDTH}u + local.x * 2u;
    let y = workgroup.y * ${OUTPUT_TILE_HEIGHT}u + local.y;

    if (firstX >= params.outputSize.x || y >= params.outputSize.y) {
        return;
    }

    let sharedCenter = vec2<u32>(
        local.x * 2u + ${MAX_GATHER_RADIUS_PIXELS}u,
        local.y + ${MAX_GATHER_RADIUS_PIXELS}u,
    );
    let first = densityAtShared(sharedCenter);
    var second = 0.0;

    if (firstX + 1u < params.outputSize.x) {
        second = densityAtShared(sharedCenter + vec2<u32>(1u, 0u));
    }

    let wordIndex = y * params.counts.w + firstX / 2u;

    output.values[wordIndex] = pack2x16float(vec2<f32>(first, second));
}

@compute @workgroup_size(${GATHER_WORKGROUP_WIDTH}, ${GATHER_WORKGROUP_HEIGHT})
fn gatherFloat(
    @builtin(workgroup_id) workgroup: vec3<u32>,
    @builtin(local_invocation_id) local: vec3<u32>,
    @builtin(local_invocation_index) localIndex: u32,
) {
    loadSharedTile(workgroup, localIndex);
    workgroupBarrier();

    let firstX = workgroup.x * ${OUTPUT_TILE_WIDTH}u + local.x * 2u;
    let y = workgroup.y * ${OUTPUT_TILE_HEIGHT}u + local.y;

    if (firstX >= params.outputSize.x || y >= params.outputSize.y) {
        return;
    }

    let sharedCenter = vec2<u32>(
        local.x * 2u + ${MAX_GATHER_RADIUS_PIXELS}u,
        local.y + ${MAX_GATHER_RADIUS_PIXELS}u,
    );
    let firstWord = y * params.counts.w + firstX;

    output.values[firstWord] = bitcast<u32>(densityAtShared(sharedCenter));

    if (firstX + 1u < params.outputSize.x) {
        output.values[firstWord + 1u] = bitcast<u32>(
            densityAtShared(sharedCenter + vec2<u32>(1u, 0u)),
        );
    }
}
`

function align(value: number, alignment: number): number {
  return Math.ceil(value / alignment) * alignment
}

function ceilDivide(value: number, divisor: number): number {
  return Math.ceil(value / divisor)
}

function finitePositive(value: number): boolean {
  return Number.isFinite(value) && value > 0
}

function reject(reason: string): WebgpuGatherPlanResult {
  return { plan: null, reason }
}

export function planWebgpuGather(
  input: WebgpuGatherPlanInput,
  limits: WebgpuGatherLimits,
  weightScale = 1,
): WebgpuGatherPlanResult {
  if (!Number.isSafeInteger(input.pointCount) || input.pointCount <= 0) {
    return reject("point count must be a positive safe integer")
  }
  if (
    !finitePositive(input.width) ||
    !finitePositive(input.height) ||
    !finitePositive(input.resolution) ||
    !finitePositive(input.radius) ||
    !finitePositive(weightScale)
  ) {
    return reject(
      "dimensions, resolution, radius, and weight scale must be positive",
    )
  }

  const targetWidth = Math.max(1, Math.round(input.width * input.resolution))
  const targetHeight = Math.max(1, Math.round(input.height * input.resolution))
  const radiusPixels = input.radius * input.resolution

  if (radiusPixels < MIN_GATHER_RADIUS_PIXELS) {
    return reject(
      `screen-space radius must be at least ${MIN_GATHER_RADIUS_PIXELS} pixels`,
    )
  }
  if (radiusPixels > MAX_GATHER_RADIUS_PIXELS) {
    return reject(
      `screen-space radius must be at most ${MAX_GATHER_RADIUS_PIXELS} pixels`,
    )
  }

  const paddingPixels = Math.ceil(radiusPixels) + 1
  const cellSize = 1 / input.resolution
  const originX = (0.5 - paddingPixels) * cellSize
  const originY = (0.5 - paddingPixels) * cellSize
  const gridWidth = targetWidth + paddingPixels * 2
  const gridHeight = targetHeight + paddingPixels * 2
  const gridCellCount = gridWidth * gridHeight

  if (!Number.isSafeInteger(gridCellCount) || gridCellCount > 0xffff_ffff) {
    return reject("screen density grid exceeds the u32 address space")
  }

  const pointBytes = input.pointCount * BYTES_PER_POINT
  const gridBytes = gridCellCount * Uint32Array.BYTES_PER_ELEMENT
  const texelBytes = input.format === "r16float" ? 2 : 4
  const outputBytesPerRow = align(
    targetWidth * texelBytes,
    COPY_BYTES_PER_ROW_ALIGNMENT,
  )
  const outputWordsPerRow = outputBytesPerRow / Uint32Array.BYTES_PER_ELEMENT
  const outputBytes = outputBytesPerRow * targetHeight
  const binWorkgroups = ceilDivide(input.pointCount, BIN_WORKGROUP_SIZE)
  const gatherWorkgroupsX = ceilDivide(targetWidth, OUTPUT_TILE_WIDTH)
  const gatherWorkgroupsY = ceilDivide(targetHeight, OUTPUT_TILE_HEIGHT)
  const storageSizes = [pointBytes, gridBytes, outputBytes]

  if (
    storageSizes.some(
      (size) =>
        !Number.isSafeInteger(size) ||
        size <= 0 ||
        size > limits.maxStorageBufferBindingSize ||
        size > limits.maxBufferSize,
    )
  ) {
    return reject("a gather storage buffer exceeds the WebGPU device limits")
  }
  if (
    binWorkgroups > limits.maxComputeWorkgroupsPerDimension ||
    gatherWorkgroupsX > limits.maxComputeWorkgroupsPerDimension ||
    gatherWorkgroupsY > limits.maxComputeWorkgroupsPerDimension
  ) {
    return reject("gather dispatch dimensions exceed the WebGPU device limits")
  }
  if (
    GATHER_WORKGROUP_WIDTH * GATHER_WORKGROUP_HEIGHT >
      limits.maxComputeInvocationsPerWorkgroup ||
    BIN_WORKGROUP_SIZE > limits.maxComputeWorkgroupSizeX ||
    GATHER_WORKGROUP_WIDTH > limits.maxComputeWorkgroupSizeX ||
    GATHER_WORKGROUP_HEIGHT > limits.maxComputeWorkgroupSizeY ||
    WORKGROUP_STORAGE_BYTES > limits.maxComputeWorkgroupStorageSize
  ) {
    return reject(
      "gather workgroup dimensions or storage exceed the WebGPU device limits",
    )
  }

  return {
    plan: {
      pointCount: input.pointCount,
      targetWidth,
      targetHeight,
      radius: input.radius,
      resolution: input.resolution,
      weightScale,
      cellSize,
      originX,
      originY,
      gridWidth,
      gridHeight,
      gridCellCount,
      paddingPixels,
      pointBytes,
      gridBytes,
      outputBytes,
      outputBytesPerRow,
      outputWordsPerRow,
      binWorkgroups,
      gatherWorkgroupsX,
      gatherWorkgroupsY,
      format: input.format,
    },
    reason: null,
  }
}

function asWebgpuRenderer(renderer: Renderer): WebgpuRendererLike | null {
  if (renderer.type !== RendererType.WEBGPU) return null

  const candidate = renderer as unknown as Partial<WebgpuRendererLike>

  if (
    !candidate.gpu?.device ||
    typeof candidate.texture?.getGpuSource !== "function"
  ) {
    return null
  }

  return candidate as WebgpuRendererLike
}

function deviceLimits(device: GPUDevice): WebgpuGatherLimits {
  return {
    maxBufferSize: Number(device.limits.maxBufferSize),
    maxStorageBufferBindingSize: Number(
      device.limits.maxStorageBufferBindingSize,
    ),
    maxComputeWorkgroupsPerDimension: Number(
      device.limits.maxComputeWorkgroupsPerDimension,
    ),
    maxComputeInvocationsPerWorkgroup: Number(
      device.limits.maxComputeInvocationsPerWorkgroup,
    ),
    maxComputeWorkgroupSizeX: Number(device.limits.maxComputeWorkgroupSizeX),
    maxComputeWorkgroupSizeY: Number(device.limits.maxComputeWorkgroupSizeY),
    maxComputeWorkgroupStorageSize: Number(
      device.limits.maxComputeWorkgroupStorageSize,
    ),
  }
}

function nextCapacity(required: number, limit: number): number {
  let capacity = 4

  while (capacity < required && capacity < limit / 2) capacity *= 2

  return Math.min(limit, Math.max(required, capacity))
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * WebGPU density accelerator for high-cardinality direct fields.
 *
 * One compute dispatch deposits point mass into a screen-space grid with
 * cloud-in-cell interpolation. A second dispatch convolves 32x16 output tiles
 * from a shared-memory grid halo. The packed output enters the same Pixi
 * RenderTexture consumed by ColorizeMesh.
 */
export class WebgpuGatherPass {
  private _device: GPUDevice | null = null
  private _parameterBuffer: GPUBuffer | null = null
  private _gridBuffer: SizedGpuBuffer | null = null
  private _outputBuffer: SizedGpuBuffer | null = null
  private _bindGroupLayout: GPUBindGroupLayout | null = null
  private _pipelineLayout: GPUPipelineLayout | null = null
  private _binPipeline: GPUComputePipeline | null = null
  private _halfPipeline: GPUComputePipeline | null = null
  private _floatPipeline: GPUComputePipeline | null = null
  private _bindGroup: GPUBindGroup | null = null
  private _boundPointBuffer: GPUBuffer | null = null
  private _boundPointCapacity = 0
  private _destroyed = false
  private _disabledReason: string | null = null
  private _dispatches = 0
  private _fallbacks = 0
  private _lastPointCount = 0
  private _lastPixelCount = 0
  private _lastGridCellCount = 0
  private _lastCellSize = 0
  private _lastFallbackReason: string | null = null
  private readonly _parameterBytes = new ArrayBuffer(PARAMETER_BUFFER_BYTES)
  private readonly _parameterFloats = new Float32Array(this._parameterBytes)
  private readonly _parameterUints = new Uint32Array(this._parameterBytes)

  get stats(): WebgpuGatherStats {
    return {
      dispatches: this._dispatches,
      fallbacks: this._fallbacks,
      pointCount: this._lastPointCount,
      pixelCount: this._lastPixelCount,
      gridCellCount: this._lastGridCellCount,
      cellSize: this._lastCellSize,
      lastFallbackReason: this._lastFallbackReason,
      disabledReason: this._disabledReason,
    }
  }

  get disabledReason(): string | null {
    return this._disabledReason
  }

  plan(
    renderer: Renderer,
    input: WebgpuGatherPlanInput,
    weightScale = 1,
  ): WebgpuGatherPlanResult {
    const webgpu = asWebgpuRenderer(renderer)

    if (!webgpu)
      return reject("renderer is not a compatible PixiJS WebGPU renderer")
    if (this._disabledReason) return reject(this._disabledReason)

    return planWebgpuGather(input, deviceLimits(webgpu.gpu.device), weightScale)
  }

  render(options: WebgpuGatherRenderOptions): boolean {
    if (this._destroyed) {
      return this._fallback("gather pass is destroyed")
    }

    const webgpu = asWebgpuRenderer(options.renderer)

    if (!webgpu) {
      return this._fallback(
        "renderer is not a compatible PixiJS WebGPU renderer",
      )
    }
    if (this._disabledReason) return this._fallback(this._disabledReason)

    const planned = planWebgpuGather(
      options,
      deviceLimits(webgpu.gpu.device),
      options.weightScale,
    )

    if (!planned.plan) {
      return this._fallback(planned.reason ?? "gather planning failed")
    }

    try {
      const plan = planned.plan

      this._bindDevice(webgpu.gpu.device)
      this._ensureResources(plan)
      this._ensureBindGroup(options.pointBuffer)
      this._writeParameters(plan)

      const device = webgpu.gpu.device
      const targetTexture = webgpu.texture.getGpuSource(options.target.source)

      device.pushErrorScope("validation")
      try {
        const encoder = device.createCommandEncoder({
          label: "pixi-heatmap-gather",
        })

        encoder.clearBuffer(this._gridBuffer!.buffer, 0, plan.gridBytes)

        const binPass = encoder.beginComputePass({
          label: "pixi-heatmap-bin-points",
        })

        binPass.setPipeline(this._binPipeline!)
        binPass.setBindGroup(0, this._bindGroup!)
        binPass.dispatchWorkgroups(plan.binWorkgroups)
        binPass.end()

        const gatherPass = encoder.beginComputePass({
          label: "pixi-heatmap-gather-pixels",
        })

        gatherPass.setPipeline(
          plan.format === "r16float"
            ? this._halfPipeline!
            : this._floatPipeline!,
        )
        gatherPass.setBindGroup(0, this._bindGroup!)
        gatherPass.dispatchWorkgroups(
          plan.gatherWorkgroupsX,
          plan.gatherWorkgroupsY,
        )
        gatherPass.end()

        encoder.copyBufferToTexture(
          {
            buffer: this._outputBuffer!.buffer,
            bytesPerRow: plan.outputBytesPerRow,
            rowsPerImage: plan.targetHeight,
          },
          { texture: targetTexture },
          {
            width: plan.targetWidth,
            height: plan.targetHeight,
            depthOrArrayLayers: 1,
          },
        )
        device.queue.submit([encoder.finish()])
      } catch (error) {
        this._captureValidationError("WebGPU gather command validation failed")
        throw error
      }
      this._captureValidationError("WebGPU gather command validation failed")

      this._dispatches++
      this._lastPointCount = plan.pointCount
      this._lastPixelCount = plan.targetWidth * plan.targetHeight
      this._lastGridCellCount = plan.gridCellCount
      this._lastCellSize = plan.cellSize
      this._lastFallbackReason = null

      return true
    } catch (error) {
      this._disabledReason = `WebGPU gather failed: ${errorMessage(error)}`

      return this._fallback(this._disabledReason)
    }
  }

  destroy(): void {
    if (this._destroyed) return

    this._destroyed = true
    this._destroyDeviceResources()
    this._device = null
  }

  private _bindDevice(device: GPUDevice): void {
    if (this._device === device) return

    this._destroyDeviceResources()
    this._device = device
    this._disabledReason = null
    this._createPipelines()
  }

  private _createPipelines(): void {
    const device = this._device!

    device.pushErrorScope("validation")
    try {
      const module = device.createShaderModule({
        label: "pixi-heatmap-gather-shader",
        code: GATHER_WGSL,
      })

      this._bindGroupLayout = device.createBindGroupLayout({
        label: "pixi-heatmap-gather-bindings",
        entries: [
          {
            binding: 0,
            visibility: GPU_SHADER_STAGE_COMPUTE,
            buffer: { type: "uniform" },
          },
          {
            binding: 1,
            visibility: GPU_SHADER_STAGE_COMPUTE,
            buffer: { type: "read-only-storage" },
          },
          {
            binding: 2,
            visibility: GPU_SHADER_STAGE_COMPUTE,
            buffer: { type: "storage" },
          },
          {
            binding: 3,
            visibility: GPU_SHADER_STAGE_COMPUTE,
            buffer: { type: "storage" },
          },
        ],
      })
      this._pipelineLayout = device.createPipelineLayout({
        label: "pixi-heatmap-gather-pipeline-layout",
        bindGroupLayouts: [this._bindGroupLayout],
      })
      this._binPipeline = device.createComputePipeline({
        label: "pixi-heatmap-bin-pipeline",
        layout: this._pipelineLayout,
        compute: { module, entryPoint: "binPoints" },
      })
      this._halfPipeline = device.createComputePipeline({
        label: "pixi-heatmap-gather-half-pipeline",
        layout: this._pipelineLayout,
        compute: { module, entryPoint: "gatherHalf" },
      })
      this._floatPipeline = device.createComputePipeline({
        label: "pixi-heatmap-gather-float-pipeline",
        layout: this._pipelineLayout,
        compute: { module, entryPoint: "gatherFloat" },
      })
      this._parameterBuffer = device.createBuffer({
        label: "pixi-heatmap-gather-parameters",
        size: PARAMETER_BUFFER_BYTES,
        usage: GPU_BUFFER_USAGE_UNIFORM | GPU_BUFFER_USAGE_COPY_DST,
      })
    } catch (error) {
      this._captureValidationError("WebGPU gather pipeline validation failed")
      throw error
    }
    this._captureValidationError("WebGPU gather pipeline validation failed")
  }

  private _ensureResources(plan: WebgpuGatherPlan): void {
    const limit = Math.min(
      Number(this._device!.limits.maxBufferSize),
      Number(this._device!.limits.maxStorageBufferBindingSize),
    )

    this._gridBuffer = this._fitBuffer(
      this._gridBuffer,
      plan.gridBytes,
      limit,
      GPU_BUFFER_USAGE_STORAGE | GPU_BUFFER_USAGE_COPY_DST,
      "pixi-heatmap-density-grid",
    )
    this._outputBuffer = this._fitBuffer(
      this._outputBuffer,
      plan.outputBytes,
      limit,
      GPU_BUFFER_USAGE_STORAGE | GPU_BUFFER_USAGE_COPY_SRC,
      "pixi-heatmap-gather-output",
    )
  }

  private _fitBuffer(
    current: SizedGpuBuffer | null,
    required: number,
    limit: number,
    usage: number,
    label: string,
  ): SizedGpuBuffer {
    const shouldGrow = !current || current.capacity < required
    const shouldShrink =
      current !== null && required * 4 <= current.capacity && required >= 4

    if (!shouldGrow && !shouldShrink) return current!

    current?.buffer.destroy()
    this._bindGroup = null
    const capacity = nextCapacity(required, limit)

    return {
      buffer: this._device!.createBuffer({
        label,
        size: capacity,
        usage,
      }),
      capacity,
    }
  }

  private _ensureBindGroup(pointBuffer: GPUBuffer): void {
    const pointCapacity = Number(pointBuffer.size)

    if (
      this._bindGroup &&
      this._boundPointBuffer === pointBuffer &&
      this._boundPointCapacity === pointCapacity
    ) {
      return
    }

    this._boundPointBuffer = pointBuffer
    this._boundPointCapacity = pointCapacity
    this._bindGroup = this._device!.createBindGroup({
      label: "pixi-heatmap-gather-bind-group",
      layout: this._bindGroupLayout!,
      entries: [
        { binding: 0, resource: { buffer: this._parameterBuffer! } },
        {
          binding: 1,
          resource: { buffer: pointBuffer, size: pointCapacity },
        },
        {
          binding: 2,
          resource: {
            buffer: this._gridBuffer!.buffer,
            size: this._gridBuffer!.capacity,
          },
        },
        {
          binding: 3,
          resource: {
            buffer: this._outputBuffer!.buffer,
            size: this._outputBuffer!.capacity,
          },
        },
      ],
    })
  }

  private _writeParameters(plan: WebgpuGatherPlan): void {
    const floats = this._parameterFloats
    const uints = this._parameterUints

    floats[0] = plan.targetWidth / plan.resolution
    floats[1] = plan.targetHeight / plan.resolution
    floats[2] = plan.resolution
    floats[3] = plan.radius
    floats[4] = plan.weightScale
    floats[5] = 0
    floats[6] = 0
    floats[7] = 0
    uints[8] = plan.pointCount
    uints[9] = plan.gridWidth
    uints[10] = plan.gridHeight
    uints[11] = plan.outputWordsPerRow
    uints[12] = plan.targetWidth
    uints[13] = plan.targetHeight
    uints[14] = plan.paddingPixels
    uints[15] = 0
    this._device!.queue.writeBuffer(
      this._parameterBuffer!,
      0,
      this._parameterBytes,
    )
  }

  private _fallback(reason: string): false {
    this._fallbacks++
    this._lastFallbackReason = reason

    return false
  }

  private _captureValidationError(prefix: string): void {
    const device = this._device

    if (!device) return

    void device
      .popErrorScope()
      .then((error) => {
        if (
          error &&
          this._device === device &&
          !this._destroyed &&
          !this._disabledReason
        ) {
          this._disabledReason = `${prefix}: ${error.message}`
        }
      })
      .catch((error: unknown) => {
        if (
          this._device === device &&
          !this._destroyed &&
          !this._disabledReason
        ) {
          this._disabledReason = `${prefix}: ${errorMessage(error)}`
        }
      })
  }

  private _destroyDeviceResources(): void {
    this._parameterBuffer?.destroy()
    this._gridBuffer?.buffer.destroy()
    this._outputBuffer?.buffer.destroy()
    this._parameterBuffer = null
    this._gridBuffer = null
    this._outputBuffer = null
    this._bindGroupLayout = null
    this._pipelineLayout = null
    this._binPipeline = null
    this._halfPipeline = null
    this._floatPipeline = null
    this._bindGroup = null
    this._boundPointBuffer = null
    this._boundPointCapacity = 0
  }
}
