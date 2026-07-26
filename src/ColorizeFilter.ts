import {
  Filter,
  GlProgram,
  GpuProgram,
  Matrix,
  Texture,
  UniformGroup,
} from "pixi.js"

import type { FilterSystem, RenderSurface, Sprite } from "pixi.js"

const COLORIZE_GL_VERTEX = /* glsl */ `
in vec2 aPosition;
out vec2 vTextureCoord;
out vec2 vIntensityUv;

uniform vec4 uInputSize;
uniform vec4 uOutputFrame;
uniform vec4 uOutputTexture;
uniform mat3 uFilterMatrix;

vec4 filterVertexPosition( void )
{
    vec2 position = aPosition * uOutputFrame.zw + uOutputFrame.xy;

    position.x = position.x * (2.0 / uOutputTexture.x) - 1.0;
    position.y = position.y * (2.0*uOutputTexture.z / uOutputTexture.y) - uOutputTexture.z;

    return vec4(position, 0.0, 1.0);
}

vec2 filterTextureCoord( void )
{
    return aPosition * (uOutputFrame.zw * uInputSize.zw);
}

vec2 getIntensityCoord( void )
{
    // Maps the (possibly screen-clipped) filter frame back into the
    // accumulation texture — same pattern as the displacement filter's
    // uFilterMatrix, computed per draw by calculateSpriteMatrix(). Sampling
    // with raw aPosition instead would stretch the whole intensity texture
    // over the clipped frame and shift the field whenever the layer extends
    // past the screen (e.g. zoomed into a pixi-viewport).
    return ( uFilterMatrix * vec3( filterTextureCoord(), 1.0 ) ).xy;
}

void main(void)
{
    gl_Position = filterVertexPosition();
    vTextureCoord = filterTextureCoord();
    vIntensityUv = getIntensityCoord();
}
`

const COLORIZE_GL_FRAGMENT = /* glsl */ `
in vec2 vTextureCoord;
in vec2 vIntensityUv;

out vec4 finalColor;

uniform sampler2D uIntensity;
uniform sampler2D uLut;
uniform float uMax;
uniform float uMode;

void main(void)
{
    vec4 intensity = texture(uIntensity, vIntensityUv);
    float density = intensity.r;

    if (uMode > 0.5) {
        density = intensity.g > 0.0 ? density / intensity.g : 0.0;
    }

    vec4 color = texture(uLut, vec2(clamp(density / uMax, 0.0, 1.0), 0.5));

    finalColor = vec4(color.rgb * color.a, color.a);
}
`

// uTexture is bound by the filter system (the 8-bit input grab) but never
// sampled: the accumulated density exceeds 1.0 and would be clamped away in
// the grab, so the intensity texture is bound directly like the displacement
// filter's uMapTexture.
const COLORIZE_WGSL = /* wgsl */ `
struct GlobalFilterUniforms {
  uInputSize:vec4<f32>,
  uInputPixel:vec4<f32>,
  uInputClamp:vec4<f32>,
  uOutputFrame:vec4<f32>,
  uGlobalFrame:vec4<f32>,
  uOutputTexture:vec4<f32>,
};

struct ColorizeUniforms {
  uFilterMatrix:mat3x3<f32>,
  uMax:f32,
  uMode:f32,
};

@group(0) @binding(0) var<uniform> gfu: GlobalFilterUniforms;
@group(0) @binding(1) var uTexture: texture_2d<f32>;
@group(0) @binding(2) var uSampler : sampler;

@group(1) @binding(0) var<uniform> colorizeUniforms : ColorizeUniforms;
@group(1) @binding(1) var uLut: texture_2d<f32>;
@group(1) @binding(2) var uLutSampler : sampler;
@group(1) @binding(3) var uIntensity: texture_2d<f32>;
@group(1) @binding(4) var uIntensitySampler : sampler;

struct VSOutput {
    @builtin(position) position: vec4<f32>,
    @location(0) uv : vec2<f32>,
    @location(1) intensityUv : vec2<f32>
  };

fn filterVertexPosition(aPosition:vec2<f32>) -> vec4<f32>
{
    var position = aPosition * gfu.uOutputFrame.zw + gfu.uOutputFrame.xy;

    position.x = position.x * (2.0 / gfu.uOutputTexture.x) - 1.0;
    position.y = position.y * (2.0*gfu.uOutputTexture.z / gfu.uOutputTexture.y) - gfu.uOutputTexture.z;

    return vec4(position, 0.0, 1.0);
}

fn filterTextureCoord( aPosition:vec2<f32> ) -> vec2<f32>
{
    return aPosition * (gfu.uOutputFrame.zw * gfu.uInputSize.zw);
}

fn getIntensityCoord( aPosition:vec2<f32> ) -> vec2<f32>
{
    // See the GL vertex shader: map the clipped filter frame back into the
    // accumulation texture instead of stretching the texture over the frame.
    return ( colorizeUniforms.uFilterMatrix * vec3( filterTextureCoord(aPosition), 1.0 ) ).xy;
}

@vertex
fn mainVertex(
  @location(0) aPosition : vec2<f32>,
) -> VSOutput {
  return VSOutput(
   filterVertexPosition(aPosition),
   filterTextureCoord(aPosition),
   getIntensityCoord(aPosition)
  );
}

@fragment
fn mainFragment(
  @location(0) uv: vec2<f32>,
  @location(1) intensityUv: vec2<f32>,
) -> @location(0) vec4<f32> {

    var intensity = textureSample(uIntensity, uIntensitySampler, intensityUv);
    var density = intensity.r;

    if (colorizeUniforms.uMode > 0.5) {
        density = select(0.0, density / intensity.g, intensity.g > 0.0);
    }

    var color = textureSample(uLut, uLutSampler, vec2<f32>(clamp(density / colorizeUniforms.uMax, 0.0, 1.0), 0.5));

    return vec4<f32>(color.rgb * color.a, color.a);
}
`

export interface ColorizeFilterOptions {
  lut: Texture
  /**
   * The accumulation texture to colorize. Sampled directly (the filter
   * system's own input grab is 8-bit and would clamp the density range).
   */
  intensity: Texture
  /**
   * The sprite the filter is attached to. Needed to map the (possibly
   * screen-clipped) filter frame back into the intensity texture, the same
   * way the displacement filter maps its map texture.
   */
  sprite: Sprite
  max?: number
  /** 0 = sum mode, 1 = mean mode. */
  mode?: number
}

/**
 * Normalizes the accumulated intensity (R channel, divided by the count in G
 * for mean mode) against uMax and maps it through the 256x1 gradient LUT.
 * Output is premultiplied by the LUT alpha, which doubles as the soft
 * visibility threshold.
 */
export class ColorizeFilter extends Filter {
  private readonly _sprite: Sprite

  constructor(options: ColorizeFilterOptions) {
    const gpuProgram = GpuProgram.from({
      vertex: { source: COLORIZE_WGSL, entryPoint: "mainVertex" },
      fragment: { source: COLORIZE_WGSL, entryPoint: "mainFragment" },
    })
    const glProgram = GlProgram.from({
      vertex: COLORIZE_GL_VERTEX,
      fragment: COLORIZE_GL_FRAGMENT,
      name: "colorize-filter",
    })

    super({
      gpuProgram,
      glProgram,
      resources: {
        colorizeUniforms: new UniformGroup({
          uFilterMatrix: { value: new Matrix(), type: "mat3x3<f32>" },
          uMax: { value: options.max ?? 10, type: "f32" },
          uMode: { value: options.mode ?? 0, type: "f32" },
        }),
        uLut: options.lut.source,
        uLutSampler: options.lut.source.style,
        uIntensity: options.intensity.source,
        uIntensitySampler: options.intensity.source.style,
      },
    })

    this._sprite = options.sprite
  }

  /**
   * Computes the frame→intensity-texture matrix at draw time (transforms are
   * fresh here, unlike in the layer's per-frame update), then runs the pass.
   */
  apply(
    filterManager: FilterSystem,
    input: Texture,
    output: RenderSurface,
    clearMode: boolean,
  ): void {
    filterManager.calculateSpriteMatrix(
      this.resources.colorizeUniforms.uniforms.uFilterMatrix as Matrix,
      this._sprite,
    )
    filterManager.applyFilter(this, input, output, clearMode)
  }

  get max(): number {
    return this.resources.colorizeUniforms.uniforms.uMax as number
  }

  set max(value: number) {
    this.resources.colorizeUniforms.uniforms.uMax = value
  }

  get mode(): number {
    return this.resources.colorizeUniforms.uniforms.uMode as number
  }

  set mode(value: number) {
    this.resources.colorizeUniforms.uniforms.uMode = value
  }

  setLut(texture: Texture): void {
    this.resources.uLut = texture.source
    this.resources.uLutSampler = texture.source.style
  }

  setIntensity(texture: Texture): void {
    this.resources.uIntensity = texture.source
    this.resources.uIntensitySampler = texture.source.style
  }
}
