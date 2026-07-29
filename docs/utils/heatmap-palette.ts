export type HeatmapPalette = [string, string, string, string]

export const DEFAULT_HEATMAP_PALETTE: Readonly<HeatmapPalette> = [
  "#0000ff",
  "#00ffff",
  "#ffff00",
  "#ff0000",
]

const PALETTE_STOPS = [0.25, 0.5, 0.75, 1] as const
const RANDOM_LIGHTNESS = [0.52, 0.68, 0.82, 0.62] as const
const RANDOM_HUE_OFFSETS = [0, 50, 105, 165] as const
const RANDOM_CHROMA_RATIO = 0.78

export function createHeatmapGradient(
  palette: readonly [string, string, string, string],
): Record<number, string> {
  return {
    0: "transparent",
    [PALETTE_STOPS[0]]: palette[0],
    [PALETTE_STOPS[1]]: palette[1],
    [PALETTE_STOPS[2]]: palette[2],
    [PALETTE_STOPS[3]]: palette[3],
  }
}

export function isDefaultHeatmapPalette(
  palette: readonly [string, string, string, string],
): boolean {
  return palette.every(
    (color, index) => color.toLowerCase() === DEFAULT_HEATMAP_PALETTE[index],
  )
}

export function randomHeatmapPalette(
  random: () => number = Math.random,
): HeatmapPalette {
  const baseHue = random() * 360
  const direction = random() < 0.5 ? -1 : 1

  return RANDOM_LIGHTNESS.map((lightness, index) =>
    oklchToHex(
      lightness,
      RANDOM_CHROMA_RATIO,
      baseHue + RANDOM_HUE_OFFSETS[index]! * direction,
    ),
  ) as HeatmapPalette
}

function oklchToHex(
  lightness: number,
  chromaRatio: number,
  hue: number,
): string {
  let low = 0
  let high = 0.4

  for (let iteration = 0; iteration < 14; iteration++) {
    const chroma = (low + high) / 2
    const rgb = oklchToLinearSrgb(lightness, chroma, hue)

    if (rgb.every((channel) => channel >= 0 && channel <= 1)) {
      low = chroma
    } else {
      high = chroma
    }
  }

  return oklchToLinearSrgb(lightness, low * chromaRatio, hue)
    .map((channel) => linearToSrgb(channel))
    .map((channel) => Math.round(Math.min(1, Math.max(0, channel)) * 255))
    .map((channel) => channel.toString(16).padStart(2, "0"))
    .join("")
    .replace(/^/, "#")
}

function oklchToLinearSrgb(
  lightness: number,
  chroma: number,
  hue: number,
): [number, number, number] {
  const radians = (hue * Math.PI) / 180
  const a = chroma * Math.cos(radians)
  const b = chroma * Math.sin(radians)
  const l = lightness + 0.3963377774 * a + 0.2158037573 * b
  const m = lightness - 0.1055613458 * a - 0.0638541728 * b
  const s = lightness - 0.0894841775 * a - 1.291485548 * b
  const l3 = l * l * l
  const m3 = m * m * m
  const s3 = s * s * s

  return [
    4.0767416621 * l3 - 3.3077115913 * m3 + 0.2309699292 * s3,
    -1.2684380046 * l3 + 2.6097574011 * m3 - 0.3413193965 * s3,
    -0.0041960863 * l3 - 0.7034186147 * m3 + 1.707614701 * s3,
  ]
}

function linearToSrgb(channel: number): number {
  return channel <= 0.0031308
    ? channel * 12.92
    : 1.055 * channel ** (1 / 2.4) - 0.055
}
