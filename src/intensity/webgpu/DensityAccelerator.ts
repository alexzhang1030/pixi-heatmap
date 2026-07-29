import { RendererType } from "pixi.js"

import { WebgpuGatherPass } from "./TiledDensityPass"

import type { Buffer, Renderer, RenderTexture } from "pixi.js"
import type { WebgpuGatherFormat, WebgpuGatherStats } from "./TiledDensityPass"
import type {
  HeatmapDensityEngine,
  HeatmapWebgpuDensityMode,
} from "../../types"

const AUTO_MIN_POINTS = 250_000
const ATOMIC_BIN_EQUIVALENT_SAMPLES = 16

interface WebgpuBufferSystemLike {
  getGPUBuffer(buffer: Buffer): GPUBuffer
}

interface WebgpuRendererLike {
  type: RendererType
  buffer: WebgpuBufferSystemLike
}

export interface WebgpuDensitySelection {
  renderer: Renderer
  requested: HeatmapWebgpuDensityMode
  format: WebgpuGatherFormat | "r8unorm"
  aggregation: boolean
  decay: number
  pointCount: number
  pointChunkSize: number
  width: number
  height: number
  resolution: number
  radius: number
  costRadius: number
}

export interface WebgpuDensityRender {
  renderer: Renderer
  target: RenderTexture
  pointBuffer: Buffer | null
  pointCount: number
  width: number
  height: number
  resolution: number
  radius: number
  format: WebgpuGatherFormat
  weightScale: number
}

function resolveGpuBuffer(
  renderer: Renderer,
  pointBuffer: Buffer | null,
): GPUBuffer | null {
  if (renderer.type !== RendererType.WEBGPU || pointBuffer === null) return null

  const candidate = renderer as unknown as Partial<WebgpuRendererLike>

  if (typeof candidate.buffer?.getGPUBuffer !== "function") return null

  return candidate.buffer.getGPUBuffer(pointBuffer)
}

export function estimateWebgpuGatherPointThreshold(
  width: number,
  height: number,
  resolution: number,
  radius: number,
): number {
  const targetWidth = Math.max(1, Math.round(width * resolution))
  const targetHeight = Math.max(1, Math.round(height * resolution))
  const radiusPixels = radius * resolution
  const extent = Math.ceil(radiusPixels)
  const gatherSamplesPerPixel = (extent * 2 + 1) ** 2
  const rasterSamplesPerPoint = (radiusPixels * 2) ** 2
  const marginalRasterSamples =
    rasterSamplesPerPoint - ATOMIC_BIN_EQUIVALENT_SAMPLES

  if (marginalRasterSamples <= 0) return Number.POSITIVE_INFINITY

  const estimatedCrossover = Math.ceil(
    (targetWidth * targetHeight * gatherSamplesPerPixel) /
      marginalRasterSamples,
  )

  return Math.max(AUTO_MIN_POINTS, estimatedCrossover)
}

/**
 * Owns the optional WebGPU density implementation and its eligibility rules.
 * The shared layer sees one engine decision and one render operation; WebGL
 * continues through the Pixi instanced raster path.
 */
export class WebgpuDensityAccelerator {
  private readonly _gather = new WebgpuGatherPass()

  get stats(): WebgpuGatherStats {
    return this._gather.stats
  }

  select(options: WebgpuDensitySelection): HeatmapDensityEngine {
    if (
      options.requested === "raster" ||
      options.format === "r8unorm" ||
      options.aggregation ||
      options.decay > 0 ||
      options.pointCount <= 0 ||
      options.pointCount > options.pointChunkSize ||
      (options.requested === "auto" &&
        options.pointCount <
          estimateWebgpuGatherPointThreshold(
            options.width,
            options.height,
            options.resolution,
            options.costRadius,
          ))
    ) {
      return "raster"
    }

    const planned = this._gather.plan(options.renderer, {
      pointCount: options.pointCount,
      width: options.width,
      height: options.height,
      resolution: options.resolution,
      radius: options.radius,
      format: options.format,
    })

    return planned.plan ? "gather" : "raster"
  }

  render(options: WebgpuDensityRender): boolean {
    const gpuBuffer = resolveGpuBuffer(options.renderer, options.pointBuffer)

    if (gpuBuffer === null) return false

    return this._gather.render({
      renderer: options.renderer,
      target: options.target,
      pointBuffer: gpuBuffer,
      pointCount: options.pointCount,
      width: options.width,
      height: options.height,
      resolution: options.resolution,
      radius: options.radius,
      format: options.format,
      weightScale: options.weightScale,
    })
  }

  destroy(): void {
    this._gather.destroy()
  }
}
