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

/** iOS ≤16 silently drops instanced draws above ~507 instances. */
export const INSTANCE_CHUNK_SIZE = 512

const FLOATS_PER_INSTANCE = 3
const BYTES_PER_INSTANCE = FLOATS_PER_INSTANCE * 4

const CORNER_DATA = new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1])

interface InstanceChunk {
  mesh: Mesh<Geometry, Shader>
  buffer: Buffer
  data: Float32Array
}

/**
 * Instanced splat pass: one unit quad per point, additive-blended into the
 * accumulation target. Instances are drawn in chunks of 512 with a shared
 * shader; the quad corners stay a divisor-0 attribute.
 *
 * Each chunk owns a separate vertex buffer. A single shared buffer with
 * per-chunk attribute offsets is not portable: pixi's WebGPU encoder binds
 * whole buffers without a bind offset, and WebGPU caps vertex attribute
 * offsets at `maxVertexBufferArrayStride` (2048) — chunk offsets of
 * 512·12·n bytes fail pipeline creation there.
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
  private readonly _chunks: InstanceChunk[] = []
  private readonly _stagingSlots: InstanceChunk[] = []
  private _stagingCursor = 0

  constructor() {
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

  /**
   * Copies (x, y, weight) triples into the chunk buffers overlapped by the
   * dirty range and uploads the affected ranges. Chunk visibility follows
   * `count`.
   */
  write(
    source: Float32Array,
    count: number,
    dirtyMin: number,
    dirtyMax: number,
  ): void {
    this._syncChunks(count)

    if (dirtyMin < 0 || dirtyMax < dirtyMin) return

    const firstChunk = Math.floor(dirtyMin / INSTANCE_CHUNK_SIZE)
    const lastChunk = Math.min(
      Math.floor(dirtyMax / INSTANCE_CHUNK_SIZE),
      this._chunks.length - 1,
    )

    for (let index = firstChunk; index <= lastChunk; index++) {
      const chunk = this._chunks[index]!
      const chunkStart = index * INSTANCE_CHUNK_SIZE
      const localMin = Math.max(dirtyMin - chunkStart, 0)
      const localMax = Math.min(dirtyMax - chunkStart, INSTANCE_CHUNK_SIZE - 1)

      chunk.data.set(
        source.subarray(
          (chunkStart + localMin) * FLOATS_PER_INSTANCE,
          (chunkStart + localMax + 1) * FLOATS_PER_INSTANCE,
        ),
        localMin * FLOATS_PER_INSTANCE,
      )
      // Ranged uploads always start at byte 0 (Buffer.update has no offset),
      // so the uploaded size must cover the dirty range end.
      chunk.buffer.update((localMax + 1) * BYTES_PER_INSTANCE)
    }
  }

  /** Hides every master and staging chunk so a clear-only render stays empty. */
  clear(): void {
    this._syncChunks(0)
    this.commitStaging()
  }

  /**
   * Copies up to INSTANCE_CHUNK_SIZE instances from `source` into the next
   * staging slot and returns the staging root (a container wrapping the
   * staging meshes, so their "add" blend mode survives the render).
   * Successive calls in one frame fill successive slots, so the caller can
   * render every staged chunk in a single renderer.render() — per-call
   * overhead dominates on WebGPU. Call commitStaging() after that render.
   */
  stageRange(
    source: Float32Array,
    start: number,
    count: number,
  ): Container {
    const staged = Math.min(count, INSTANCE_CHUNK_SIZE)
    let slot = this._stagingSlots[this._stagingCursor]

    if (!slot) {
      slot = this._createStagingSlot()
      this._stagingSlots.push(slot)
      this.stagingRoot.addChild(slot.mesh)
    }
    this._stagingCursor++

    slot.data.set(
      source.subarray(
        start * FLOATS_PER_INSTANCE,
        (start + staged) * FLOATS_PER_INSTANCE,
      ),
    )
    slot.buffer.update(staged * BYTES_PER_INSTANCE)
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

    if (
      this._stagingSlots.length >
      Math.max(used * 2, used + 16)
    ) {
      this._trimStagingSlots(used + 4)
    } else if (used === 0) {
      this._trimStagingSlots(0)
    }
  }

  destroy(): void {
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

  private _createStagingSlot(): InstanceChunk {
    const buffer = new Buffer({
      data: new Float32Array(INSTANCE_CHUNK_SIZE * FLOATS_PER_INSTANCE),
      usage: BufferUsage.VERTEX | BufferUsage.COPY_DST,
      shrinkToFit: false,
      label: "heatmap-staging",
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
    mesh.renderable = false

    return { mesh, buffer, data: buffer.data as Float32Array }
  }

  private _syncChunks(count: number): void {
    const needed = Math.max(
      count > 0 ? 1 : 0,
      Math.ceil(count / INSTANCE_CHUNK_SIZE),
    )

    if (needed === 0) {
      this._trimChunks(0)
    } else if (
      this._chunks.length >
      Math.max(needed * 2, needed + 16)
    ) {
      this._trimChunks(needed + 4)
    }

    while (this._chunks.length < needed) {
      const buffer = new Buffer({
        data: new Float32Array(INSTANCE_CHUNK_SIZE * FLOATS_PER_INSTANCE),
        usage: BufferUsage.VERTEX | BufferUsage.COPY_DST,
        shrinkToFit: false,
        label: "heatmap-instances-chunk",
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
      this._chunks.push({ mesh, buffer, data: buffer.data as Float32Array })
      this.root.addChild(mesh)
    }

    for (let i = 0; i < this._chunks.length; i++) {
      const start = i * INSTANCE_CHUNK_SIZE
      const chunkCount = Math.min(INSTANCE_CHUNK_SIZE, count - start)
      const chunk = this._chunks[i]!

      chunk.mesh.renderable = chunkCount > 0
      chunk.mesh.geometry.instanceCount = Math.max(0, chunkCount)
    }
  }

  private _trimChunks(keep: number): void {
    const retired = this._chunks.splice(keep)

    for (const chunk of retired) {
      this.root.removeChild(chunk.mesh)
      chunk.mesh.geometry.destroy(false)
      chunk.buffer.destroy()
      chunk.mesh.destroy()
    }
  }

  private _trimStagingSlots(keep: number): void {
    const retired = this._stagingSlots.splice(keep)

    for (const slot of retired) {
      this.stagingRoot.removeChild(slot.mesh)
      slot.mesh.geometry.destroy(false)
      slot.buffer.destroy()
      slot.mesh.destroy()
    }
  }
}
