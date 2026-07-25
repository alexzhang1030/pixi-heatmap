export const SPLAT_GL_VERTEX = /* glsl */ `
in vec2 aPosition;
in vec2 aInstancePosition;
in float aInstanceWeight;

out vec2 vDist;
out float vWeight;

uniform mat3 uProjectionMatrix;
uniform mat3 uWorldTransformMatrix;
uniform mat3 uTransformMatrix;
uniform float uRadius;
uniform float uWeightScale;

void main() {
    vec2 local = aInstancePosition + aPosition * uRadius;
    mat3 mvp = uProjectionMatrix * uWorldTransformMatrix * uTransformMatrix;

    gl_Position = vec4((mvp * vec3(local, 1.0)).xy, 0.0, 1.0);
    vDist = aPosition;
    vWeight = aInstanceWeight * uWeightScale;
}
`

export const SPLAT_GL_FRAGMENT = /* glsl */ `
in vec2 vDist;
in float vWeight;

out vec4 finalColor;

void main() {
    float d2 = dot(vDist, vDist);
    float k = max(0.0, 1.0 - d2);

    // g carries the raw weight sum (the mean-mode divisor). It must live in
    // a color channel: pixi's WebGPU "add" blend is one/one for color but
    // src-alpha/one-minus-src-alpha for alpha, so accumulating the count in
    // alpha would break on WebGPU. WebGL "add" is one/one everywhere.
    finalColor = vec4(k * k * vWeight, vWeight, 0.0, 1.0);
}
`

// Binding contract (verified against pixijs mesh adapters): group 0 global
// uniforms and group 1 mesh local uniforms are auto-assigned by MeshPipe when
// the structs/vars are named exactly GlobalUniforms/globalUniforms and
// LocalUniforms/localUniforms. Group 2 is ours.
export const SPLAT_WGSL = /* wgsl */ `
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

struct HeatUniforms {
    uRadius: f32,
    uWeightScale: f32,
}

@group(0) @binding(0) var<uniform> globalUniforms : GlobalUniforms;
@group(1) @binding(0) var<uniform> localUniforms : LocalUniforms;
@group(2) @binding(0) var<uniform> heatUniforms : HeatUniforms;

struct VertexOutput {
    @builtin(position) position: vec4<f32>,
    @location(0) dist: vec2<f32>,
    @location(1) weight: f32,
}

@vertex
fn mainVert(
    @location(0) aPosition: vec2<f32>,
    @location(1) aInstancePosition: vec2<f32>,
    @location(2) aInstanceWeight: f32,
) -> VertexOutput {
    let mvp = globalUniforms.uProjectionMatrix
        * globalUniforms.uWorldTransformMatrix
        * localUniforms.uTransformMatrix;
    let local = aInstancePosition + aPosition * heatUniforms.uRadius;

    var output: VertexOutput;

    output.position = vec4<f32>((mvp * vec3<f32>(local, 1.0)).xy, 0.0, 1.0);
    output.dist = aPosition;
    output.weight = aInstanceWeight * heatUniforms.uWeightScale;

    return output;
}

@fragment
fn mainFrag(
    @location(0) dist: vec2<f32>,
    @location(1) weight: f32,
) -> @location(0) vec4<f32> {
    let d2 = dot(dist, dist);
    let k = max(0.0, 1.0 - d2);

    // See the GLSL twin: g accumulates the weight sum because pixi's WebGPU
    // "add" blend is only pure-additive on the color channels.
    return vec4<f32>(k * k * weight, weight, 0.0, 1.0);
}
`

// Fullscreen multiply pass: a single quad stretched to the render-target
// size, the instance weight repurposed as the decay factor. uSize carries
// full (not half) extents so the sampled uv spans the source exactly.
export const DECAY_GL_VERTEX = /* glsl */ `
in vec2 aPosition;
in vec2 aInstancePosition;
in float aInstanceWeight;

out vec2 vUv;
out float vWeight;

uniform mat3 uProjectionMatrix;
uniform mat3 uWorldTransformMatrix;
uniform mat3 uTransformMatrix;
uniform vec2 uSize;
uniform float uWeightScale;

void main() {
    vec2 local = aInstancePosition + (aPosition * 0.5 + 0.5) * uSize;
    mat3 mvp = uProjectionMatrix * uWorldTransformMatrix * uTransformMatrix;

    gl_Position = vec4((mvp * vec3(local, 1.0)).xy, 0.0, 1.0);
    vUv = aPosition * 0.5 + 0.5;
    vWeight = aInstanceWeight * uWeightScale;
}
`

export const DECAY_GL_FRAGMENT = /* glsl */ `
in vec2 vUv;
in float vWeight;

out vec4 finalColor;

uniform sampler2D uTexture;

void main() {
    finalColor = texture(uTexture, vUv) * vWeight;
}
`

export const DECAY_WGSL = /* wgsl */ `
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

struct DecayUniforms {
    uSize: vec2<f32>,
    uWeightScale: f32,
}

@group(0) @binding(0) var<uniform> globalUniforms : GlobalUniforms;
@group(1) @binding(0) var<uniform> localUniforms : LocalUniforms;
@group(2) @binding(0) var<uniform> decayUniforms : DecayUniforms;
@group(2) @binding(1) var uTexture: texture_2d<f32>;
@group(2) @binding(2) var uSampler: sampler;

struct VertexOutput {
    @builtin(position) position: vec4<f32>,
    @location(0) uv: vec2<f32>,
    @location(1) weight: f32,
}

@vertex
fn mainVert(
    @location(0) aPosition: vec2<f32>,
    @location(1) aInstancePosition: vec2<f32>,
    @location(2) aInstanceWeight: f32,
) -> VertexOutput {
    let mvp = globalUniforms.uProjectionMatrix
        * globalUniforms.uWorldTransformMatrix
        * localUniforms.uTransformMatrix;
    let local = aInstancePosition + (aPosition * 0.5 + vec2<f32>(0.5, 0.5)) * decayUniforms.uSize;

    var output: VertexOutput;

    output.position = vec4<f32>((mvp * vec3<f32>(local, 1.0)).xy, 0.0, 1.0);
    output.uv = aPosition * 0.5 + vec2<f32>(0.5, 0.5);
    output.weight = aInstanceWeight * decayUniforms.uWeightScale;

    return output;
}

@fragment
fn mainFrag(
    @location(0) uv: vec2<f32>,
    @location(1) weight: f32,
) -> @location(0) vec4<f32> {
    return textureSample(uTexture, uSampler, uv) * weight;
}
`
