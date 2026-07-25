// Raw WebGL2 test: is additive blending into an RGBA16F render target
// actually accumulating on this machine? Draws the same quad twice with
// ONE/ONE blending and reads back.
import puppeteer from 'puppeteer-core'

const browser = await puppeteer.launch({
  executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  headless: true,
  args: ['--enable-unsafe-webgpu'],
})
const page = await browser.newPage()
page.on('console', (m) => console.log('[console]', m.text()))

await page.goto('http://localhost:8791/lab.html?backend=webgl&burst=0')
const out = await page.evaluate(() => {
  const canvas = document.createElement('canvas')
  canvas.width = 64
  canvas.height = 64
  const gl = canvas.getContext('webgl2')
  if (!gl) return { error: 'no webgl2' }

  const extCBF = gl.getExtension('EXT_color_buffer_float')
  const extFB = gl.getExtension('EXT_float_blend')

  const tex = gl.createTexture()
  gl.bindTexture(gl.TEXTURE_2D, tex)
  gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA16F, 64, 64)
  const fb = gl.createFramebuffer()
  gl.bindFramebuffer(gl.FRAMEBUFFER, fb)
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0)
  const fbStatus = gl.checkFramebufferStatus(gl.FRAMEBUFFER)

  const vs = `#version 300 es
  void main(){ gl_Position = vec4(0.0,0.0,0.0,1.0); gl_PointSize = 32.0; }`
  const fs = `#version 300 es
  precision highp float;
  out vec4 o;
  void main(){ o = vec4(1.0, 1.0, 0.0, 1.0); }`
  const compile = (type, src) => {
    const s = gl.createShader(type)
    gl.shaderSource(s, src)
    gl.compileShader(s)
    return s
  }
  const prog = gl.createProgram()
  gl.attachShader(prog, compile(gl.VERTEX_SHADER, vs))
  gl.attachShader(prog, compile(gl.FRAGMENT_SHADER, fs))
  gl.linkProgram(prog)
  gl.useProgram(prog)

  gl.clearColor(0, 0, 0, 0)
  gl.clear(gl.COLOR_BUFFER_BIT)
  gl.enable(gl.BLEND)
  gl.blendFunc(gl.ONE, gl.ONE)
  gl.drawArrays(gl.POINTS, 0, 1)
  gl.drawArrays(gl.POINTS, 0, 1)

  const px = new Float32Array(4)
  gl.readPixels(32, 32, 1, 1, gl.RGBA, gl.FLOAT, px)
  const readErr = gl.getError()

  return {
    extCBF: !!extCBF,
    extFloatBlend: !!extFB,
    fbStatus,
    fbComplete: fbStatus === gl.FRAMEBUFFER_COMPLETE,
    afterTwoAdditiveDraws: Array.from(px),
    readErr,
  }
})
console.log(JSON.stringify(out))
await browser.close()
