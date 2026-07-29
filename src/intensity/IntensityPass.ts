import {
  Buffer,
  BufferUsage,
  Container,
  Geometry,
  Mesh,
  Shader,
  UniformGroup,
} from "pixi.js"

import { SPLAT_GL_FRAGMENT, SPLAT_GL_VERTEX, SPLAT_WGSL } from "./shaders"
import {
  WebgpuStagingUploader,
  type WebgpuUploadStats,
} from "./webgpu/StagingUploader"

import type { Renderer } from "pixi.js"

/** Desktop/WebGPU draw ceiling: one million direct splats fit in one draw. */
export const INSTANCE_CHUNK_SIZE = 1_048_576
/** iOS WebKit has shipped devices that drop draws above ~507 instances. */
export const IOS_INSTANCE_CHUNK_SIZE = 512
const MIN_INSTANCE_CAPACITY = 512

interface NavigatorLike {
  userAgent?: string
  platform?: string
  maxTouchPoints?: number
}

export function preferredInstanceChunkSize(
  browser: NavigatorLike | undefined = typeof navigator === "undefined"
    ? undefined
    : navigator,
): number {
  if (!browser) return INSTANCE_CHUNK_SIZE

  const userAgent = browser.userAgent ?? ""
  const isiOSDevice = /iPad|iPhone|iPod/.test(userAgent)
  const isDesktopModeIPad =
    browser.platform === "MacIntel" && (browser.maxTouchPoints ?? 0) > 1

  return isiOSDevice || isDesktopModeIPad
    ? IOS_INSTANCE_CHUNK_SIZE
    : INSTANCE_CHUNK_SIZE
}

const FLOATS_PER_INSTANCE = 3
const BYTES_PER_INSTANCE = FLOATS_PER_INSTANCE * 4

const CORNER_DATA = new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1])

function instanceCapacity(required: number, limit: number): number {
  const minimum = Math.min(MIN_INSTANCE_CAPACITY, limit)
  let capacity = minimum

  while (capacity < required && capacity < limit) {
    capacity = Math.min(capacity * 2, limit)
  }

  return capacity
}

interface InstanceChunk {
  mesh: Mesh<Geometry, Shader>
  buffer: Buffer
  data: Float32Array
}

interface PendingInstanceUpload {
  chunk: InstanceChunk
  source: Float32Array
  sourceFloatOffset: number
  destinationFloatOffset: number
  floatCount: number
}

/**
 * Instanced splat pass: one unit quad per point, additive-blended into the
 * accumulation target. Desktop chunks grow geometrically up to 1,048,576
 * instances, while iOS chunks stay at 512; the quad corners remain a
 * divisor-0 attribute.
 *
 * Each chunk owns a separate vertex buffer. A single shared buffer with
 * per-chunk attribute offsets is not portable: pixi's WebGPU encoder binds
 * whole buffers without a bind offset, and WebGPU caps vertex attribute
 * offsets at `maxVertexBufferArrayStride` (2048) — large per-chunk byte
 * offsets fail pipeline creation there.
 */
export class IntensityPass {
  readonly root: Container
  /** Wraps the staging mesh: a mesh rendered as the root of renderer.render()
   * loses its own blend mode (blend modes are consumed from children, not the
   * root), so incremental splats must render through a parent container. */
  readonly stagingRoot: Container

  private readonly _shader: Shader
  private readonly _cornerBuffer: Buffer
  private readonly _uniforms: UniformGroup
  private readonly _chunkSize: number
  private readonly _chunks: InstanceChunk[] = []
  private readonly _stagingSlots: InstanceChunk[] = []
  private readonly _pendingUploads: PendingInstanceUpload[] = []
  private readonly _webgpuUploader = new WebgpuStagingUploader()
  private _stagingCursor = 0

  constructor(chunkSize: number = preferredInstanceChunkSize()) {
    this._chunkSize = Math.max(1, Math.floor(chunkSize))
    this._cornerBuffer = new Buffer({
      data: CORNER_DATA,
      usage: BufferUsage.VERTEX,
      label: "heatmap-quad",
    })
    this._uniforms = new UniformGroup({
      uRadius: { value: 25, type: "f32" },
      uWeightScale: { value: 1, type: "f32" },
    })
    this._shader = Shader.from({
      gl: {
        vertex: SPLAT_GL_VERTEX,
        fragment: SPLAT_GL_FRAGMENT,
        name: "heatmap-splat",
      },
      gpu: {
        vertex: { source: SPLAT_WGSL, entryPoint: "mainVert" },
        fragment: { source: SPLAT_WGSL, entryPoint: "mainFrag" },
      },
      resources: { heatUniforms: this._uniforms },
    })
    this.root = new Container({ label: "heatmap-splat-root" })
    this.stagingRoot = new Container({ label: "heatmap-splat-staging" })
  }

  get radius(): number {
    return this._uniforms.uniforms.uRadius as number
  }

  set radius(value: number) {
    this._uniforms.uniforms.uRadius = value
  }

  get weightScale(): number {
    return this._uniforms.uniforms.uWeightScale as number
  }

  set weightScale(value: number) {
    this._uniforms.uniforms.uWeightScale = value
  }

  get chunkSize(): number {
    return this._chunkSize
  }

  get webgpuUploadStats(): WebgpuUploadStats {
    return this._webgpuUploader.stats
  }

  /** Returns the single master buffer eligible for backend acceleration. */
  getPointBuffer(count: number): Buffer | null {
    if (count <= 0 || this._chunks.length !== 1) return null

    const chunk = this._chunks[0]!

    if (chunk.mesh.geometry.instanceCount < count) return null

    return chunk.buffer
  }

  /**
   * Queues (x, y, weight) triples for the chunks overlapped by the dirty
   * range. `upload()` selects the renderer-specific transfer path before the
   * chunks draw. Chunk visibility follows `count`.
   */
  write(
    source: Float32Array,
    count: number,
    dirtyMin: number,
    dirtyMax: number,
  ): void {
    this._syncChunks(count)

    if (dirtyMin < 0 || dirtyMax < dirtyMin) return

    const firstChunk = Math.floor(dirtyMin / this._chunkSize)
    const lastChunk = Math.min(
      Math.floor(dirtyMax / this._chunkSize),
      this._chunks.length - 1,
    )

    for (let index = firstChunk; index <= lastChunk; index++) {
      const chunk = this._chunks[index]!
      const chunkStart = index * this._chunkSize
      const localMin = Math.max(dirtyMin - chunkStart, 0)
      const localMax = Math.min(dirtyMax - chunkStart, this._chunkSize - 1)

      this._pendingUploads.push({
        chunk,
        source,
        sourceFloatOffset: (chunkStart + localMin) * FLOATS_PER_INSTANCE,
        destinationFloatOffset: localMin * FLOATS_PER_INSTANCE,
        floatCount: (localMax - localMin + 1) * FLOATS_PER_INSTANCE,
      })
    }
  }

  /**
   * Uploads every queued master or append range for the renderer that will
   * consume it. WebGPU copies directly from the source into a mapped staging
   * ring. WebGL keeps the stable CPU-side Pixi buffers and updates them once
   * per affected chunk.
   */
  upload(renderer: Renderer): void {
    if (this._pendingUploads.length === 0) return

    const requests = this._pendingUploads.map((upload) => ({
      destination: upload.chunk.buffer,
      source: upload.source,
      sourceFloatOffset: upload.sourceFloatOffset,
      destinationByteOffset:
        upload.destinationFloatOffset * Float32Array.BYTES_PER_ELEMENT,
      floatCount: upload.floatCount,
      stagingByteCapacity: upload.chunk.data.byteLength,
    }))

    if (this._webgpuUploader.upload(renderer, requests)) {
      for (const upload of this._pendingUploads) {
        // Direct WebGPU uploads leave the stable Pixi CPU array unchanged,
        // so the final GPU buffer stays authoritative until explicit teardown.
        upload.chunk.buffer.autoGarbageCollect = false
      }
      this._pendingUploads.length = 0

      return
    }

    const updateEnds = new Map<InstanceChunk, number>()

    for (const upload of this._pendingUploads) {
      upload.chunk.data.set(
        upload.source.subarray(
          upload.sourceFloatOffset,
          upload.sourceFloatOffset + upload.floatCount,
        ),
        upload.destinationFloatOffset,
      )
      updateEnds.set(
        upload.chunk,
        Math.max(
          updateEnds.get(upload.chunk) ?? 0,
          upload.destinationFloatOffset + upload.floatCount,
        ),
      )
    }
    for (const [chunk, floatEnd] of updateEnds) {
      // Pixi's WebGL Buffer.update has no destination offset, so the upload
      // covers the prefix through the final changed float.
      chunk.buffer.update(floatEnd * Float32Array.BYTES_PER_ELEMENT)
    }
    this._pendingUploads.length = 0
  }

  /** Hides every master and staging chunk so a clear-only render stays empty. */
  clear(): void {
    this._pendingUploads.length = 0
    this._syncChunks(0)
    this.commitStaging()
  }

  /**
   * Queues up to `chunkSize` instances from `source` for the next staging
   * slot and returns the staging root (a container wrapping the staging
   * meshes, so their "add" blend mode survives the render).
   * Successive calls in one frame fill successive slots, so the caller can
   * render every staged chunk in a single renderer.render() — per-call
   * overhead dominates on WebGPU. Call commitStaging() after that render.
   */
  stageRange(source: Float32Array, start: number, count: number): Container {
    const staged = Math.min(count, this._chunkSize)
    let slot = this._stagingSlots[this._stagingCursor]

    if (!slot) {
      slot = this._createStagingSlot(staged)
      this._stagingSlots.push(slot)
      this.stagingRoot.addChild(slot.mesh)
    } else {
      this._fitChunk(slot, staged)
    }
    this._stagingCursor++

    this._pendingUploads.push({
      chunk: slot,
      source,
      sourceFloatOffset: start * FLOATS_PER_INSTANCE,
      destinationFloatOffset: 0,
      floatCount: staged * FLOATS_PER_INSTANCE,
    })
    slot.mesh.geometry.instanceCount = staged
    slot.mesh.renderable = true

    return this.stagingRoot
  }

  /** Hides the staged slots after the render that consumed them. */
  commitStaging(): void {
    const used = this._stagingCursor

    for (const slot of this._stagingSlots) {
      slot.mesh.renderable = false
    }
    this._stagingCursor = 0

    if (this._stagingSlots.length > Math.max(used * 2, used + 2)) {
      this._trimStagingSlots(used + 1)
    } else if (used === 0) {
      this._trimStagingSlots(0)
    }
  }

  destroy(): void {
    this._pendingUploads.length = 0
    this._webgpuUploader.destroy()
    // geometries first: Mesh.destroy() nulls its geometry reference
    for (const chunk of this._chunks) {
      chunk.mesh.geometry.destroy(false)
      chunk.buffer.destroy()
    }
    this._chunks.length = 0
    for (const slot of this._stagingSlots) {
      slot.mesh.geometry.destroy(false)
      slot.buffer.destroy()
      slot.mesh.destroy()
    }
    this._stagingSlots.length = 0
    this.root.destroy({ children: true })
    this.stagingRoot.destroy({ children: false })
    this._cornerBuffer.destroy()
    // Shader.from() returns cached GlProgram/GpuProgram objects shared by
    // every heatmap layer. Destroy only this shader's bindings and keep the
    // cached programs live for sibling layers.
    this._shader.destroy()
  }

  private _createStagingSlot(required: number): InstanceChunk {
    const slot = this._createChunk(
      instanceCapacity(required, this._chunkSize),
      "heatmap-staging",
    )

    slot.mesh.renderable = false

    return slot
  }

  private _createChunk(capacity: number, label: string): InstanceChunk {
    const buffer = new Buffer({
      data: new Float32Array(capacity * FLOATS_PER_INSTANCE),
      usage: BufferUsage.VERTEX | BufferUsage.COPY_DST | BufferUsage.STORAGE,
      shrinkToFit: true,
      label,
    })

    const geometry = new Geometry({
      attributes: {
        aPosition: { buffer: this._cornerBuffer, format: "float32x2" },
        aInstancePosition: {
          buffer,
          format: "float32x2",
          stride: BYTES_PER_INSTANCE,
          instance: true,
        },
        aInstanceWeight: {
          buffer,
          format: "float32",
          stride: BYTES_PER_INSTANCE,
          offset: 8,
          instance: true,
        },
      },
      topology: "triangle-strip",
      instanceCount: 0,
    })

    geometry.autoGarbageCollect = false

    const mesh = new Mesh({ geometry, shader: this._shader })

    mesh.blendMode = "add"

    return { mesh, buffer, data: buffer.data as Float32Array }
  }

  private _fitChunk(chunk: InstanceChunk, required: number): void {
    const current = chunk.data.length / FLOATS_PER_INSTANCE
    const desired = instanceCapacity(required, this._chunkSize)
    const shouldGrow = desired > current
    const shouldShrink = desired < current && required * 4 <= current

    if (!shouldGrow && !shouldShrink) return

    this._discardPendingUploads(chunk)
    const data = new Float32Array(desired * FLOATS_PER_INSTANCE)

    data.set(chunk.data.subarray(0, Math.min(chunk.data.length, data.length)))
    chunk.data = data
    chunk.buffer.data = data
  }

  private _syncChunks(count: number): void {
    const needed = Math.max(
      count > 0 ? 1 : 0,
      Math.ceil(count / this._chunkSize),
    )

    if (needed === 0) {
      this._trimChunks(0)
    } else if (this._chunks.length > needed + 1) {
      this._trimChunks(needed + 1)
    }

    while (this._chunks.length < needed) {
      const index = this._chunks.length
      const start = index * this._chunkSize
      const required = Math.min(this._chunkSize, count - start)
      const chunk = this._createChunk(
        instanceCapacity(required, this._chunkSize),
        "heatmap-instances-chunk",
      )

      this._chunks.push(chunk)
      this.root.addChild(chunk.mesh)
    }

    for (let i = 0; i < this._chunks.length; i++) {
      const start = i * this._chunkSize
      const chunkCount = Math.min(this._chunkSize, count - start)
      const chunk = this._chunks[i]!

      if (chunkCount > 0) this._fitChunk(chunk, chunkCount)
      chunk.mesh.renderable = chunkCount > 0
      chunk.mesh.geometry.instanceCount = Math.max(0, chunkCount)
    }
  }

  private _trimChunks(keep: number): void {
    const retired = this._chunks.splice(keep)

    for (const chunk of retired) {
      this._discardPendingUploads(chunk)
      this.root.removeChild(chunk.mesh)
      chunk.mesh.geometry.destroy(false)
      chunk.buffer.destroy()
      chunk.mesh.destroy()
    }
  }

  private _trimStagingSlots(keep: number): void {
    const retired = this._stagingSlots.splice(keep)

    for (const slot of retired) {
      this._discardPendingUploads(slot)
      this.stagingRoot.removeChild(slot.mesh)
      slot.mesh.geometry.destroy(false)
      slot.buffer.destroy()
      slot.mesh.destroy()
    }
  }

  private _discardPendingUploads(chunk: InstanceChunk): void {
    for (let index = this._pendingUploads.length - 1; index >= 0; index--) {
      if (this._pendingUploads[index]!.chunk === chunk) {
        this._pendingUploads.splice(index, 1)
      }
    }
  }
}
