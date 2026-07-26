import {
  Buffer,
  BufferUsage,
  Geometry,
  Mesh,
  Shader,
  Texture,
  UniformGroup,
} from "pixi.js"

import {
  DECAY_GL_FRAGMENT,
  DECAY_GL_VERTEX,
  DECAY_WGSL,
} from "./intensity/shaders"

const CORNER_DATA = new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1])

/**
 * Single-instance multiply pass for streaming decay: renders a fullscreen
 * quad sampling `source` multiplied by the decay factor into the ping-pong
 * target with replace blending.
 */
export class DecayPass {
  readonly mesh: Mesh<Geometry, Shader>

  private readonly _shader: Shader
  private readonly _uniforms: UniformGroup
  private readonly _instanceBuffer: Buffer

  constructor() {
    this._uniforms = new UniformGroup({
      uSize: { value: new Float32Array([1, 1]), type: "vec2<f32>" },
      uWeightScale: { value: 1, type: "f32" },
    })
    this._instanceBuffer = new Buffer({
      data: new Float32Array([0, 0, 1]),
      usage: BufferUsage.VERTEX | BufferUsage.COPY_DST,
      label: "heatmap-decay-instance",
    })

    const geometry = new Geometry({
      attributes: {
        aPosition: {
          buffer: new Buffer({
            data: CORNER_DATA,
            usage: BufferUsage.VERTEX,
            label: "heatmap-quad",
          }),
          format: "float32x2",
        },
        aInstancePosition: {
          buffer: this._instanceBuffer,
          format: "float32x2",
          stride: 12,
          instance: true,
        },
        aInstanceWeight: {
          buffer: this._instanceBuffer,
          format: "float32",
          stride: 12,
          offset: 8,
          instance: true,
        },
      },
      topology: "triangle-strip",
      instanceCount: 1,
    })

    geometry.autoGarbageCollect = false

    this._shader = Shader.from({
      gl: {
        vertex: DECAY_GL_VERTEX,
        fragment: DECAY_GL_FRAGMENT,
        name: "heatmap-decay",
      },
      gpu: {
        vertex: { source: DECAY_WGSL, entryPoint: "mainVert" },
        fragment: { source: DECAY_WGSL, entryPoint: "mainFrag" },
      },
      resources: {
        decayUniforms: this._uniforms,
        uTexture: Texture.WHITE.source,
        uSampler: Texture.WHITE.source.style,
      },
    })
    this.mesh = new Mesh({ geometry, shader: this._shader })
    this.mesh.blendMode = "none"
  }

  /** Sets the sampled texture, the target size and the decay factor. */
  set(source: Texture, width: number, height: number, decay: number): void {
    const resources = this._shader.resources

    resources.uTexture = source.source
    resources.uSampler = source.source.style

    const size = this._uniforms.uniforms.uSize as Float32Array

    size[0] = width
    size[1] = height

    const data = this._instanceBuffer.data as Float32Array

    data[2] = decay
    this._instanceBuffer.update()
  }

  destroy(): void {
    this.mesh.geometry.destroy(true)
    this.mesh.destroy()
    // Shader.from() caches the programs across every decay pass.
    this._shader.destroy()
  }
}
