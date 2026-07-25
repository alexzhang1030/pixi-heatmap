import { BufferImageSource, Texture } from "pixi.js"

import type { HeatmapGradient } from "./types"

export const LUT_SIZE = 256

const NAMED_COLORS: Record<string, number> = {
  transparent: 0x00000000,
  black: 0x000000ff,
  white: 0xffffffff,
  red: 0xff0000ff,
  green: 0x008000ff,
  lime: 0x00ff00ff,
  blue: 0x0000ffff,
  yellow: 0xffff00ff,
  cyan: 0x00ffffff,
  aqua: 0x00ffffff,
  magenta: 0xff00ffff,
  fuchsia: 0xff00ffff,
  orange: 0xffa500ff,
  purple: 0x800080ff,
  pink: 0xffc0cbff,
  gray: 0x808080ff,
  grey: 0x808080ff,
  silver: 0xc0c0c0ff,
  maroon: 0x800000ff,
  olive: 0x808000ff,
  navy: 0x000080ff,
  teal: 0x008080ff,
}

export function parseColor(color: string): [number, number, number, number] {
  const input = color.trim().toLowerCase()

  const named = NAMED_COLORS[input]

  if (named !== undefined) {
    return [
      (named >>> 24) & 0xff,
      (named >>> 16) & 0xff,
      (named >>> 8) & 0xff,
      named & 0xff,
    ]
  }

  if (input.startsWith("#")) {
    const hex = input.slice(1)

    if (hex.length === 3 || hex.length === 4) {
      const r = parseInt(hex[0]! + hex[0]!, 16)
      const g = parseInt(hex[1]! + hex[1]!, 16)
      const b = parseInt(hex[2]! + hex[2]!, 16)
      const a = hex.length === 4 ? parseInt(hex[3]! + hex[3]!, 16) : 255

      return [r, g, b, a]
    }

    if (hex.length === 6 || hex.length === 8) {
      const value = parseInt(hex, 16)
      const a = hex.length === 8 ? value & 0xff : 255

      return [
        (value >>> (hex.length === 8 ? 24 : 16)) & 0xff,
        (value >>> (hex.length === 8 ? 16 : 8)) & 0xff,
        (value >>> (hex.length === 8 ? 8 : 0)) & 0xff,
        a,
      ]
    }
  }

  const fn = input.match(/^rgba?\(([^)]+)\)$/)

  if (fn) {
    const parts = fn[1]!.split(/[\s,/]+/).filter((part) => part.length > 0)
    const channels = parts
      .slice(0, 3)
      .map((part) =>
        part.endsWith("%") ? (parseFloat(part) / 100) * 255 : parseFloat(part),
      )
    const alpha = parts.length > 3 ? parseFloat(parts[3]!) : 1

    return [channels[0]!, channels[1]!, channels[2]!, Math.round(alpha * 255)]
  }

  throw new Error(`pixi-heatmap: unsupported color "${color}"`)
}

interface ColorStop {
  offset: number
  r: number
  g: number
  b: number
  a: number
}

function sortStops(gradient: HeatmapGradient): ColorStop[] {
  const stops: ColorStop[] = []

  for (const key of Object.keys(gradient)) {
    const offset = Number(key)

    if (!Number.isFinite(offset)) {
      throw new Error(`pixi-heatmap: gradient stop "${key}" is not a number`)
    }

    const [r, g, b, a] = parseColor(gradient[offset]!)

    stops.push({ offset: Math.min(1, Math.max(0, offset)), r, g, b, a })
  }

  if (stops.length === 0) {
    throw new Error("pixi-heatmap: gradient needs at least one stop")
  }

  stops.sort((a, b) => a.offset - b.offset)

  return stops
}

/**
 * Builds the 256x1 RGBA lookup table. Alpha is the interpolated stop alpha
 * scaled by the normalized intensity, so density 0 is fully transparent and
 * the fade acts as a soft threshold. `minOpacity` raises the floor for any
 * non-zero entry.
 */
export function buildLutData(
  gradient: HeatmapGradient,
  minOpacity = 0,
  out: Uint8ClampedArray = new Uint8ClampedArray(LUT_SIZE * 4),
): Uint8ClampedArray {
  const stops = sortStops(gradient)
  const floor = Math.round(Math.min(1, Math.max(0, minOpacity)) * 255)

  let next = 0

  for (let i = 0; i < LUT_SIZE; i++) {
    const t = i / (LUT_SIZE - 1)

    while (next < stops.length - 1 && stops[next + 1]!.offset < t) next++

    const a = stops[next]!
    const b = stops[Math.min(next + 1, stops.length - 1)]!
    const span = b.offset - a.offset
    const mix = span > 0 ? (t - a.offset) / span : 0

    const base = Math.round(a.a + (b.a - a.a) * mix)
    // LUT[0] must stay fully transparent so empty regions render nothing.
    const alpha =
      i === 0 ? 0 : Math.min(255, Math.max(Math.round(base * t), floor))

    out[i * 4] = a.r + (b.r - a.r) * mix
    out[i * 4 + 1] = a.g + (b.g - a.g) * mix
    out[i * 4 + 2] = a.b + (b.b - a.b) * mix
    out[i * 4 + 3] = alpha
  }

  return out
}

export function createGradientTexture(data: Uint8ClampedArray): Texture {
  const source = new BufferImageSource({
    resource: data,
    width: LUT_SIZE,
    height: 1,
    format: "rgba8unorm",
    alphaMode: "no-premultiply-alpha",
    scaleMode: "linear",
  })

  return new Texture({ source })
}
