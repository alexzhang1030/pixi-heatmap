import { type Renderer, VERSION } from "pixi.js"

/**
 * Before PixiJS 8.20, WebGPU hardcodes every render pipeline's color target format to
 * `bgra8unorm` (`GpuStateSystem.getColorTargets`) and never includes the
 * active render target's format in the pipeline cache key. Rendering into
 * any other format — such as this package's `r16float` intensity target —
 * produces invalid command buffers ("Attachment state ... is not compatible")
 * that Dawn silently drops, so nothing is drawn.
 *
 * This shim patches the three involved systems on a single WebGPU renderer
 * instance so pipelines are built for — and cached per — the active render
 * target's actual format:
 *
 * 1. `GpuRenderTargetAdaptor.startRenderPass` records the target's format.
 * 2. `GpuStateSystem.getColorTargets` uses that recorded format.
 * 3. `PipelineSystem._updatePipeHash` nests the pipeline cache per format.
 *
 * Canvas (`bgra8unorm`) renders keep pixi's exact original behavior.
 */

interface ColorTargetLike {
  format: string
}

interface GpuStateLike {
  _hmColorFormat?: string
  getColorTargets: (state: unknown, count: number) => ColorTargetLike[]
}

interface PipelineLike {
  _pipeCache: Record<string, unknown>
  _hmColorFormat?: string
  _updatePipeHash: () => void
}

interface RenderTargetLike {
  colorTextures?: Array<{ format?: string }>
}

interface AdaptorRendererLike {
  pipeline: PipelineLike
  state: GpuStateLike
}

interface AdaptorLike {
  _renderer: AdaptorRendererLike
  _hmFormatFixPatched?: boolean
  startRenderPass: (
    renderTarget: RenderTargetLike,
    ...rest: unknown[]
  ) => unknown
}

interface WebgpuRendererLike {
  name?: string
  pipeline?: PipelineLike
  state?: GpuStateLike
  renderTarget?: { adaptor?: AdaptorLike }
}

export function ensureWebgpuPipelineFormats(
  renderer: Renderer,
  pixiVersion = VERSION,
): void {
  const webgpu = renderer as unknown as WebgpuRendererLike

  if (webgpu.name !== "webgpu") return

  // PixiJS 8.20 added native format-aware pipelines. Use the public version
  // instead of inspecting the active cache, which can be null between passes.
  const minor = /^8\.(\d+)\./.exec(pixiVersion)?.[1]
  if (minor !== undefined && Number(minor) >= 20) return

  const pipeline = webgpu.pipeline
  const state = webgpu.state
  const adaptor = webgpu.renderTarget?.adaptor

  if (adaptor?._hmFormatFixPatched) return

  const compatible =
    pipeline !== undefined &&
    typeof pipeline._pipeCache === "object" &&
    pipeline._pipeCache !== null &&
    typeof pipeline._updatePipeHash === "function" &&
    state !== undefined &&
    typeof state.getColorTargets === "function" &&
    adaptor !== undefined &&
    typeof adaptor.startRenderPass === "function" &&
    adaptor._renderer?.pipeline === pipeline &&
    adaptor._renderer?.state === state

  if (!compatible) {
    throw new Error(
      "pixi-heatmap: unsupported PixiJS WebGPU renderer internals; expected the renderer shape validated with PixiJS 8.19",
    )
  }

  adaptor._hmFormatFixPatched = true
  pipeline._hmColorFormat = "bgra8unorm"
  state._hmColorFormat = "bgra8unorm"

  const origStartRenderPass = adaptor.startRenderPass

  adaptor.startRenderPass = function (
    renderTarget: RenderTargetLike,
    ...rest: unknown[]
  ): unknown {
    const format = renderTarget?.colorTextures?.[0]?.format ?? "bgra8unorm"

    this._renderer.pipeline._hmColorFormat = format
    this._renderer.state._hmColorFormat = format

    return origStartRenderPass.call(this, renderTarget, ...rest)
  }

  const origGetColorTargets = state.getColorTargets

  state.getColorTargets = function (
    stateArg: unknown,
    count: number,
  ): ColorTargetLike[] {
    const targets = origGetColorTargets.call(this, stateArg, count)
    const format = this._hmColorFormat

    if (!format || format === "bgra8unorm") return targets

    return targets.map((target) =>
      target.format === format ? target : { ...target, format },
    )
  }

  const origUpdatePipeHash = pipeline._updatePipeHash

  pipeline._updatePipeHash = function (): void {
    origUpdatePipeHash.call(this)

    const base = this._pipeCache as Record<string, unknown> & {
      __hmByFormat?: Record<string, Record<string, unknown>>
    }
    const byFormat = (base.__hmByFormat ??= Object.create(null))
    const format = this._hmColorFormat ?? "bgra8unorm"
    const bucket = (byFormat[format] ??= Object.create(null))

    this._pipeCache = bucket
  }
}
