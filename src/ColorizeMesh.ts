import { Mesh, MeshGeometry, Shader, Texture, UniformGroup } from "pixi.js"

const COLORIZE_GL_VERTEX = /* glsl */ `
in vec2 aPosition;
in vec2 aUV;

out vec2 vUv;
out vec4 vColor;

uniform mat3 uProjectionMatrix;
uniform mat3 uWorldTransformMatrix;
uniform vec4 uWorldColorAlpha;
uniform mat3 uTransformMatrix;
uniform vec4 uColor;

void main() {
    mat3 mvp = uProjectionMatrix * uWorldTransformMatrix * uTransformMatrix;

    gl_Position = vec4((mvp * vec3(aPosition, 1.0)).xy, 0.0, 1.0);
    vUv = aUV;
    vColor = uWorldColorAlpha * uColor;
}
`

const COLORIZE_GL_FRAGMENT = /* glsl */ `
in vec2 vUv;
in vec4 vColor;

out vec4 finalColor;

uniform sampler2D uIntensity;
uniform sampler2D uPreviousIntensity;
uniform sampler2D uLut;
uniform float uMax;
uniform float uMode;
uniform float uIntensityMix;

void main() {
    vec4 intensity = mix(
        texture(uPreviousIntensity, vUv),
        texture(uIntensity, vUv),
        uIntensityMix
    );
    float density = intensity.r;

    if (uMode > 0.5) {
        density = intensity.g > 0.0 ? density / intensity.g : 0.0;
    }

    vec4 color = texture(uLut, vec2(clamp(density / uMax, 0.0, 1.0), 0.5));
    vec4 premultiplied = vec4(color.rgb * color.a, color.a);

    finalColor = premultiplied * vColor;
}
`

const COLORIZE_WGSL = /* wgsl */ `
struct GlobalUniforms {
    uProjectionMatrix: mat3x3<f32>,
    uWorldTransformMatrix: mat3x3<f32>,
    uWorldColorAlpha: vec4<f32>,
    uResolution: vec2<f32>,
}

struct LocalUniforms {
    uTransformMatrix: mat3x3<f32>,
    uColor: vec4<f32>,
    uRound: f32,
}

struct ColorizeUniforms {
    uMax: f32,
    uMode: f32,
    uIntensityMix: f32,
}

@group(0) @binding(0) var<uniform> globalUniforms: GlobalUniforms;
@group(1) @binding(0) var<uniform> localUniforms: LocalUniforms;
@group(2) @binding(0) var<uniform> colorizeUniforms: ColorizeUniforms;
@group(2) @binding(1) var uLut: texture_2d<f32>;
@group(2) @binding(2) var uLutSampler: sampler;
@group(2) @binding(3) var uIntensity: texture_2d<f32>;
@group(2) @binding(4) var uIntensitySampler: sampler;
@group(2) @binding(5) var uPreviousIntensity: texture_2d<f32>;
@group(2) @binding(6) var uPreviousIntensitySampler: sampler;

struct VertexOutput {
    @builtin(position) position: vec4<f32>,
    @location(0) uv: vec2<f32>,
    @location(1) color: vec4<f32>,
}

@vertex
fn mainVert(
    @location(0) aPosition: vec2<f32>,
    @location(1) aUV: vec2<f32>,
) -> VertexOutput {
    let mvp = globalUniforms.uProjectionMatrix
        * globalUniforms.uWorldTransformMatrix
        * localUniforms.uTransformMatrix;

    var output: VertexOutput;

    output.position = vec4<f32>((mvp * vec3<f32>(aPosition, 1.0)).xy, 0.0, 1.0);
    output.uv = aUV;
    output.color = globalUniforms.uWorldColorAlpha * localUniforms.uColor;

    return output;
}

@fragment
fn mainFrag(
    @location(0) uv: vec2<f32>,
    @location(1) tint: vec4<f32>,
) -> @location(0) vec4<f32> {
    let intensity = mix(
        textureSample(
            uPreviousIntensity,
            uPreviousIntensitySampler,
            uv,
        ),
        textureSample(uIntensity, uIntensitySampler, uv),
        colorizeUniforms.uIntensityMix,
    );
    var density = intensity.r;

    if (colorizeUniforms.uMode > 0.5) {
        density = select(0.0, density / intensity.g, intensity.g > 0.0);
    }

    let color = textureSample(
        uLut,
        uLutSampler,
        vec2<f32>(clamp(density / colorizeUniforms.uMax, 0.0, 1.0), 0.5),
    );
    let premultiplied = vec4<f32>(color.rgb * color.a, color.a);

    return premultiplied * tint;
}
`

export interface ColorizeMeshOptions {
  width: number
  height: number
  lut: Texture
  intensity: Texture
  max?: number
  /** 0 = sum mode, 1 = mean mode. */
  mode?: number
}

/**
 * Direct display pass for an accumulated heatmap texture. A custom mesh
 * mixes the previous and current accumulation targets before sampling the
 * gradient LUT in one draw, keeping the layer's normal transform, clipping,
 * tint and alpha behavior.
 */
export class ColorizeMesh {
  readonly mesh: Mesh<MeshGeometry, Shader>

  private readonly _geometry: MeshGeometry
  private readonly _shader: Shader
  private readonly _uniforms: UniformGroup

  constructor(options: ColorizeMeshOptions) {
    this._uniforms = new UniformGroup({
      uMax: { value: options.max ?? 10, type: "f32" },
      uMode: { value: options.mode ?? 0, type: "f32" },
      uIntensityMix: { value: 1, type: "f32" },
    })
    this._geometry = new MeshGeometry({
      positions: new Float32Array(8),
      uvs: new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]),
      indices: new Uint32Array([0, 1, 2, 0, 2, 3]),
      shrinkBuffersToFit: false,
    })
    this._geometry.autoGarbageCollect = false
    this._shader = Shader.from({
      gl: {
        vertex: COLORIZE_GL_VERTEX,
        fragment: COLORIZE_GL_FRAGMENT,
        name: "heatmap-colorize",
      },
      gpu: {
        vertex: { source: COLORIZE_WGSL, entryPoint: "mainVert" },
        fragment: { source: COLORIZE_WGSL, entryPoint: "mainFrag" },
      },
      resources: {
        colorizeUniforms: this._uniforms,
        uLut: options.lut.source,
        uLutSampler: options.lut.source.style,
        uIntensity: options.intensity.source,
        uIntensitySampler: options.intensity.source.style,
        uPreviousIntensity: options.intensity.source,
        uPreviousIntensitySampler: options.intensity.source.style,
      },
    })
    this.mesh = new Mesh({
      geometry: this._geometry,
      shader: this._shader,
      label: "heatmap-colorize",
    })
    this.resize(options.width, options.height)
  }

  get resources(): Shader["resources"] {
    return this._shader.resources
  }

  get max(): number {
    return this._uniforms.uniforms.uMax as number
  }

  set max(value: number) {
    this._uniforms.uniforms.uMax = value
  }

  get mode(): number {
    return this._uniforms.uniforms.uMode as number
  }

  set mode(value: number) {
    this._uniforms.uniforms.uMode = value
  }

  get intensityMix(): number {
    return this._uniforms.uniforms.uIntensityMix as number
  }

  set intensityMix(value: number) {
    this._uniforms.uniforms.uIntensityMix = value
  }

  resize(width: number, height: number): void {
    const positions = this._geometry.positions

    positions[0] = 0
    positions[1] = 0
    positions[2] = width
    positions[3] = 0
    positions[4] = width
    positions[5] = height
    positions[6] = 0
    positions[7] = height
    this._geometry.getBuffer("aPosition").update()
  }

  setLut(texture: Texture): void {
    this._shader.resources.uLut = texture.source
    this._shader.resources.uLutSampler = texture.source.style
  }

  setIntensity(texture: Texture): void {
    this._shader.resources.uIntensity = texture.source
    this._shader.resources.uIntensitySampler = texture.source.style
  }

  setPreviousIntensity(texture: Texture): void {
    this._shader.resources.uPreviousIntensity = texture.source
    this._shader.resources.uPreviousIntensitySampler = texture.source.style
  }

  destroy(): void {
    this._geometry.destroy(true)
    this.mesh.destroy()
    this._shader.destroy()
  }
}
