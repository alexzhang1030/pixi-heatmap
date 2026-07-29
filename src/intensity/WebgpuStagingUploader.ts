import { BufferUsage, RendererType } from "pixi.js"

import type { Buffer, Renderer } from "pixi.js"

export const WEBGPU_STAGING_RING_SIZE = 4

export interface WebgpuUploadRequest {
  destination: Buffer
  source: Float32Array
  sourceFloatOffset: number
  destinationByteOffset: number
  floatCount: number
  stagingByteCapacity: number
}

export interface WebgpuUploadStats {
  stagedUploads: number
  stagedBytes: number
  fallbackUploads: number
  fallbackBytes: number
  ringSlots: number
}

interface GpuBufferSystemLike {
  getGPUBuffer(buffer: Buffer): GPUBuffer
}

interface GpuEncoderLike {
  commandEncoder: GPUCommandEncoder | null
  renderStart(...args: unknown[]): void
  postrender(...args: unknown[]): void
}

interface WebgpuRendererLike {
  type: RendererType
  gpu: { device: GPUDevice }
  buffer: GpuBufferSystemLike
  encoder: GpuEncoderLike
}

interface PendingCopy {
  source: GPUBuffer
  destination: GPUBuffer
  destinationOffset: number
  size: number
}

interface PendingBatch {
  copies: PendingCopy[]
  submitted(): void
}

interface RendererUploadHook {
  pending: PendingBatch[]
  active: PendingBatch[]
}

type SlotState = "mapped" | "queued" | "inflight" | "failed" | "destroyed"

interface StagingSlot {
  buffer: GPUBuffer
  capacity: number
  state: SlotState
}

const rendererUploadHooks = new WeakMap<object, RendererUploadHook>()

function asWebgpuRenderer(renderer: Renderer): WebgpuRendererLike | null {
  if (renderer.type !== RendererType.WEBGPU) return null

  const candidate = renderer as unknown as Partial<WebgpuRendererLike>

  if (
    !candidate.gpu?.device ||
    typeof candidate.buffer?.getGPUBuffer !== "function" ||
    typeof candidate.encoder?.renderStart !== "function" ||
    typeof candidate.encoder.postrender !== "function"
  ) {
    throw new Error(
      "pixi-heatmap: unsupported PixiJS WebGPU upload internals; expected the renderer shape validated with PixiJS 8.19",
    )
  }

  return candidate as WebgpuRendererLike
}

function ensureRendererUploadHook(
  renderer: WebgpuRendererLike,
): RendererUploadHook {
  const existing = rendererUploadHooks.get(renderer as object)

  if (existing) return existing

  const encoder = renderer.encoder
  const originalRenderStart = encoder.renderStart
  const originalPostrender = encoder.postrender
  const hook: RendererUploadHook = { pending: [], active: [] }

  encoder.renderStart = function (...args: unknown[]): void {
    originalRenderStart.apply(this, args)

    const commandEncoder = this.commandEncoder

    if (
      !commandEncoder ||
      typeof commandEncoder.copyBufferToBuffer !== "function"
    ) {
      throw new Error(
        "pixi-heatmap: PixiJS WebGPU command encoder is unavailable during renderStart",
      )
    }

    const batches = hook.pending.splice(0)

    hook.active.push(...batches)
    for (const batch of batches) {
      for (const copy of batch.copies) {
        commandEncoder.copyBufferToBuffer(
          copy.source,
          0,
          copy.destination,
          copy.destinationOffset,
          copy.size,
        )
      }
    }
  }

  encoder.postrender = function (...args: unknown[]): void {
    originalPostrender.apply(this, args)

    const batches = hook.active.splice(0)

    for (const batch of batches) batch.submitted()
  }

  rendererUploadHooks.set(renderer as object, hook)

  return hook
}

function align4(value: number): number {
  return (value + 3) & ~3
}

function validateRequest(request: WebgpuUploadRequest): void {
  const sourceEnd = request.sourceFloatOffset + request.floatCount

  if (
    !Number.isSafeInteger(request.sourceFloatOffset) ||
    request.sourceFloatOffset < 0 ||
    !Number.isSafeInteger(request.floatCount) ||
    request.floatCount < 0 ||
    sourceEnd > request.source.length
  ) {
    throw new RangeError("WebGPU upload source range is invalid")
  }
  if (
    !Number.isSafeInteger(request.destinationByteOffset) ||
    request.destinationByteOffset < 0 ||
    request.destinationByteOffset % 4 !== 0
  ) {
    throw new RangeError(
      "WebGPU upload destination offset must be 4-byte aligned",
    )
  }
}

/**
 * Four-slot mapped upload ring for PixiJS WebGPU vertex buffers.
 *
 * Each upload writes directly from the retained point source into mapped
 * staging memory. The next Pixi render records copyBufferToBuffer before its
 * render pass, so the copy and splat draw share one command encoder and queue
 * submission. Slots remap asynchronously after that submission.
 */
export class WebgpuStagingUploader {
  private _device: GPUDevice | null = null
  private readonly _slots: StagingSlot[] = []
  private _cursor = 0
  private _destroyed = false
  private _stagedUploads = 0
  private _stagedBytes = 0
  private _fallbackUploads = 0
  private _fallbackBytes = 0

  get stats(): WebgpuUploadStats {
    return {
      stagedUploads: this._stagedUploads,
      stagedBytes: this._stagedBytes,
      fallbackUploads: this._fallbackUploads,
      fallbackBytes: this._fallbackBytes,
      ringSlots: this._slots.length,
    }
  }

  upload(
    renderer: Renderer,
    requests: readonly WebgpuUploadRequest[],
  ): boolean {
    if (requests.length === 0) return renderer.type === RendererType.WEBGPU

    const webgpu = asWebgpuRenderer(renderer)

    if (!webgpu) return false
    if (this._destroyed) {
      throw new Error("pixi-heatmap: WebGPU staging uploader is destroyed")
    }

    for (const request of requests) validateRequest(request)
    this._bindDevice(webgpu.gpu.device)

    const slots = this._selectSlots(requests)

    if (!slots) {
      this._fallback(webgpu, requests)

      return true
    }

    const destinations = requests.map((request) =>
      webgpu.buffer.getGPUBuffer(request.destination),
    )

    for (let index = 0; index < requests.length; index++) {
      const request = requests[index]!
      const slot = slots[index]!
      const mapped = new Float32Array(
        slot.buffer.getMappedRange(),
        0,
        request.floatCount,
      )

      mapped.set(
        request.source.subarray(
          request.sourceFloatOffset,
          request.sourceFloatOffset + request.floatCount,
        ),
      )
    }

    const copies: PendingCopy[] = []

    for (let index = 0; index < requests.length; index++) {
      const request = requests[index]!
      const slot = slots[index]!
      const size = request.floatCount * Float32Array.BYTES_PER_ELEMENT

      slot.buffer.unmap()
      slot.state = "queued"
      copies.push({
        source: slot.buffer,
        destination: destinations[index]!,
        destinationOffset: request.destinationByteOffset,
        size,
      })
      this._stagedUploads++
      this._stagedBytes += size
    }

    const hook = ensureRendererUploadHook(webgpu)

    hook.pending.push({
      copies,
      submitted: () => this._remap(slots),
    })

    return true
  }

  destroy(): void {
    if (this._destroyed) return

    this._destroyed = true
    for (const slot of this._slots) {
      slot.state = "destroyed"
      slot.buffer.destroy()
    }
    this._slots.length = 0
    this._device = null
  }

  private _bindDevice(device: GPUDevice): void {
    if (this._device === device) return

    for (const slot of this._slots) {
      slot.state = "destroyed"
      slot.buffer.destroy()
    }
    this._slots.length = 0
    this._cursor = 0
    this._device = device
  }

  private _selectSlots(
    requests: readonly WebgpuUploadRequest[],
  ): StagingSlot[] | null {
    if (requests.length > WEBGPU_STAGING_RING_SIZE) return null

    const selected: StagingSlot[] = []
    const used = new Set<StagingSlot>()

    for (const request of requests) {
      const byteLength = request.floatCount * Float32Array.BYTES_PER_ELEMENT
      const required = align4(Math.max(byteLength, request.stagingByteCapacity))
      let slot = this._findMappedSlot(required, used)

      if (!slot && this._slots.length < WEBGPU_STAGING_RING_SIZE) {
        slot = this._createSlot(required)
      }
      if (!slot) {
        const replaceable = this._findReplaceableSlot(used)

        if (replaceable) {
          const index = this._slots.indexOf(replaceable)

          replaceable.state = "destroyed"
          replaceable.buffer.destroy()
          slot = this._createSlot(required, index)
        }
      }
      if (!slot) return null

      selected.push(slot)
      used.add(slot)
      this._cursor =
        this._slots.length > 0
          ? (this._slots.indexOf(slot) + 1) % this._slots.length
          : 0
    }

    return selected
  }

  private _findMappedSlot(
    required: number,
    used: Set<StagingSlot>,
  ): StagingSlot | null {
    for (let offset = 0; offset < this._slots.length; offset++) {
      const index = (this._cursor + offset) % this._slots.length
      const slot = this._slots[index]!

      if (
        !used.has(slot) &&
        slot.state === "mapped" &&
        slot.capacity >= required
      ) {
        return slot
      }
    }

    return null
  }

  private _findReplaceableSlot(used: Set<StagingSlot>): StagingSlot | null {
    for (let offset = 0; offset < this._slots.length; offset++) {
      const index = (this._cursor + offset) % this._slots.length
      const slot = this._slots[index]!

      if (
        !used.has(slot) &&
        (slot.state === "mapped" || slot.state === "failed")
      ) {
        return slot
      }
    }

    return null
  }

  private _createSlot(required: number, replaceIndex = -1): StagingSlot {
    const slot: StagingSlot = {
      buffer: this._device!.createBuffer({
        label: "pixi-heatmap-upload-staging",
        size: required,
        usage: BufferUsage.MAP_WRITE | BufferUsage.COPY_SRC,
        mappedAtCreation: true,
      }),
      capacity: required,
      state: "mapped",
    }

    if (replaceIndex >= 0) {
      this._slots[replaceIndex] = slot
    } else {
      this._slots.push(slot)
    }

    return slot
  }

  private _fallback(
    renderer: WebgpuRendererLike,
    requests: readonly WebgpuUploadRequest[],
  ): void {
    const queue = renderer.gpu.device.queue

    for (const request of requests) {
      const destination = renderer.buffer.getGPUBuffer(request.destination)
      const byteLength = request.floatCount * Float32Array.BYTES_PER_ELEMENT

      queue.writeBuffer(
        destination,
        request.destinationByteOffset,
        request.source.buffer as ArrayBuffer,
        request.source.byteOffset +
          request.sourceFloatOffset * Float32Array.BYTES_PER_ELEMENT,
        byteLength,
      )
      this._fallbackUploads++
      this._fallbackBytes += byteLength
    }
  }

  private _remap(slots: readonly StagingSlot[]): void {
    for (const slot of slots) {
      if (slot.state === "destroyed") continue

      slot.state = "inflight"
      try {
        void slot.buffer.mapAsync(BufferUsage.MAP_WRITE).then(
          () => {
            if (slot.state === "destroyed") return
            slot.state = "mapped"
          },
          () => {
            if (slot.state === "destroyed") return
            slot.state = "failed"
          },
        )
      } catch {
        slot.state = "failed"
      }
    }
  }
}
