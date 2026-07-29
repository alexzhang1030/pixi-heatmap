import { DOMAdapter } from "pixi.js"
import { describe, expect, it } from "vitest"

import { HeatmapLayer } from "../src/HeatmapLayer"

DOMAdapter.set({
  ...DOMAdapter.get(),
  createCanvas: () => ({ getContext: () => null }),
} as never)

describe("HeatmapLayer option validation", () => {
  it("applies opt-in quality defaults through the public optimization profile", () => {
    const layer = new HeatmapLayer({
      width: 100,
      height: 100,
      optimization: "auto",
    })

    expect(layer.optimizationProfile).toEqual({
      mode: "auto",
      strategy: "adaptive-throughput",
      accumulationPrecision: "high",
      maxIntensity: "auto",
      toneMapping: "adaptive",
      toneMappingExponent: 1,
      aggregation: true,
      resolution: "adaptive",
      worker: "auto",
      pointStorage: "retained",
      webgpuDensity: "auto",
    })

    layer.destroy()
  })

  it("selects the wide-range quality profile on dataset replacement", () => {
    const layer = new HeatmapLayer({
      width: 100,
      height: 100,
      minZoom: 1,
      maxZoom: 40,
      optimization: "auto",
    })

    layer.setRaw(new Float32Array([50, 50, 1]))

    expect(layer.optimizationProfile).toMatchObject({
      mode: "auto",
      strategy: "wide-range-quality",
      aggregation: false,
      resolution: 1,
    })

    layer.destroy()
  })

  it("keeps explicit options authoritative in auto mode", () => {
    const layer = new HeatmapLayer({
      width: 100,
      height: 100,
      minZoom: 1,
      maxZoom: 40,
      optimization: "auto",
      accumulationPrecision: "balanced",
      maxIntensity: 25,
      toneMapping: "linear",
      aggregation: true,
      resolution: 0.5,
      worker: false,
      pointStorage: "retained",
      webgpuDensity: "auto",
    })

    layer.setRaw(new Float32Array([50, 50, 1]))

    expect(layer.optimizationProfile).toEqual({
      mode: "auto",
      strategy: "wide-range-quality",
      accumulationPrecision: "balanced",
      maxIntensity: 25,
      toneMapping: "linear",
      toneMappingExponent: 1,
      aggregation: true,
      resolution: 0.5,
      worker: false,
      pointStorage: "retained",
      webgpuDensity: "auto",
    })

    layer.destroy()
  })

  it("configures bounded aggregate point storage", () => {
    const layer = new HeatmapLayer({
      width: 100,
      height: 100,
      pointStorage: "aggregate",
      aggregationCellSize: 4,
      optimization: "auto",
    })

    expect(layer.optimizationProfile).toMatchObject({
      pointStorage: "aggregate",
      aggregation: false,
      worker: false,
    })
    expect(layer.aggregateStorageBytes).toBeGreaterThan(0)
    layer.destroy()
  })

  it("requires a persistent sum field for aggregate point storage", () => {
    expect(
      () =>
        new HeatmapLayer({
          width: 100,
          height: 100,
          pointStorage: "aggregate",
          decay: 0.1,
        }),
    ).toThrow(/pointStorage.*decay 0/)
  })

  it("lifts weak density when auto optimization sees a dominant peak", () => {
    const layer = new HeatmapLayer({
      width: 100,
      height: 100,
      minZoom: 1,
      maxZoom: 8,
      optimization: "auto",
      maxIntensity: 16_384,
    })
    const points = new Float32Array(64 * 3)

    points[2] = 16_384
    for (let index = 1; index < 64; index++) {
      points[index * 3] = index
      points[index * 3 + 1] = index
      points[index * 3 + 2] = 1
    }
    layer.setRaw(points)

    const profile = layer.optimizationProfile

    expect(profile.toneMapping).toBe("adaptive")
    expect(profile.toneMappingExponent).toBeLessThan(1)
    expect(Math.pow(1 / 16_384, profile.toneMappingExponent)).toBeGreaterThan(
      0.05,
    )

    layer.destroy()
  })

  it("keeps adaptive tone mapping stable around one tiny noise value", () => {
    const layer = new HeatmapLayer({
      width: 100,
      height: 100,
      optimization: "auto",
      maxIntensity: 100,
    })
    const points = new Float32Array(64 * 3)

    for (let index = 0; index < 63; index++) {
      points[index * 3] = index
      points[index * 3 + 1] = index
      points[index * 3 + 2] = 10
    }
    points[63 * 3] = 63
    points[63 * 3 + 1] = 63
    points[63 * 3 + 2] = 1e-9
    layer.setRaw(points)

    expect(layer.optimizationProfile.toneMappingExponent).toBe(1)

    layer.destroy()
  })

  it.each([
    [{ width: 0, height: 100 }, "width"],
    [{ width: 100, height: Number.NaN }, "height"],
    [{ width: 100, height: 100, radius: 0 }, "radius"],
    [{ width: 100, height: 100, resolution: 0 }, "resolution"],
    [
      { width: 100, height: 100, aggregationCellSize: 0 },
      "aggregationCellSize",
    ],
    [{ width: 100, height: 100, maxIntensity: 0 }, "maxIntensity"],
    [{ width: 100, height: 100, decay: -0.1 }, "decay"],
    [{ width: 100, height: 100, decay: 1.1 }, "decay"],
    [{ width: 100, height: 100, minOpacity: 1.1 }, "minOpacity"],
    [{ width: 100, height: 100, minZoom: 0 }, "minZoom"],
    [{ width: 100, height: 100, maxZoom: Number.POSITIVE_INFINITY }, "maxZoom"],
  ] as const)("rejects invalid %s", (options, field) => {
    expect(() => new HeatmapLayer(options)).toThrow(
      new RegExp(`${field}.*finite|${field}.*between`),
    )
  })

  it("accepts inclusive unit-interval endpoints", () => {
    const layer = new HeatmapLayer({
      width: 100,
      height: 100,
      decay: 1,
      minOpacity: 1,
    })

    layer.destroy()
  })

  it("requires minZoom to be at or below maxZoom", () => {
    expect(
      () =>
        new HeatmapLayer({
          width: 100,
          height: 100,
          minZoom: 2,
          maxZoom: 1,
        }),
    ).toThrow(/minZoom.*maxZoom/)
  })

  it("rejects the unsupported mean aggregation mode", () => {
    expect(
      () =>
        new HeatmapLayer({
          width: 100,
          height: 100,
          aggregationMode: "mean" as never,
        }),
    ).toThrow(/aggregationMode.*sum/)
  })

  it("rejects an unsupported accumulation precision", () => {
    expect(
      () =>
        new HeatmapLayer({
          width: 100,
          height: 100,
          accumulationPrecision: "ultra" as never,
        }),
    ).toThrow(/accumulationPrecision.*balanced.*high/)
  })

  it("validates and exposes the WebGPU density policy", () => {
    const layer = new HeatmapLayer({
      width: 100,
      height: 100,
      webgpuDensity: "gather",
    })

    expect(layer.optimizationProfile.webgpuDensity).toBe("gather")
    layer.destroy()

    expect(
      () =>
        new HeatmapLayer({
          width: 100,
          height: 100,
          webgpuDensity: "compute" as never,
        }),
    ).toThrow(/webgpuDensity.*auto.*raster.*gather/)
  })

  it("rejects an unsupported optimization mode", () => {
    expect(
      () =>
        new HeatmapLayer({
          width: 100,
          height: 100,
          optimization: "turbo" as never,
        }),
    ).toThrow(/optimization.*manual.*auto/)
  })

  it("rejects an unsupported tone-mapping mode", () => {
    expect(
      () =>
        new HeatmapLayer({
          width: 100,
          height: 100,
          toneMapping: "log" as never,
        }),
    ).toThrow(/toneMapping.*linear.*adaptive/)
  })

  it("uses high-precision accumulation when float blending is available", () => {
    const layer = new HeatmapLayer({
      width: 100,
      height: 100,
      aggregation: false,
      accumulationPrecision: "high",
    })
    const renderer = {
      gl: {
        getExtension: (name: string) =>
          ["EXT_float_blend", "OES_texture_float_linear"].includes(name)
            ? {}
            : null,
      },
      context: { extensions: { colorBufferFloat: {} } },
      render: () => {},
    }

    layer.addPoint({ x: 50, y: 50, value: 1 })
    layer.update(renderer as never)

    expect((layer as never as { _format: string })._format).toBe("r32float")

    layer.destroy()
  })

  it("keeps balanced accumulation when float32 linear filtering is unavailable", () => {
    const layer = new HeatmapLayer({
      width: 100,
      height: 100,
      aggregation: false,
      accumulationPrecision: "high",
    })
    const renderer = {
      gl: {
        getExtension: (name: string) =>
          name === "EXT_float_blend" ? {} : null,
      },
      context: { extensions: { colorBufferFloat: {} } },
      render: () => {},
    }

    layer.addPoint({ x: 50, y: 50, value: 1 })
    layer.update(renderer as never)

    expect((layer as never as { _format: string })._format).toBe("r16float")

    layer.destroy()
  })

  it("uses single-channel normalized accumulation without float color buffers", () => {
    const layer = new HeatmapLayer({
      width: 100,
      height: 100,
      aggregation: false,
    })
    const renderer = {
      gl: { getExtension: () => null },
      context: { extensions: {} },
      render: () => {},
    }

    layer.addPoint({ x: 50, y: 50, value: 1 })
    layer.update(renderer as never)

    expect((layer as never as { _format: string })._format).toBe("r8unorm")

    layer.destroy()
  })

  it("validates runtime numeric setters", () => {
    const layer = new HeatmapLayer({ width: 100, height: 100 })

    expect(() => layer.setZoom(0)).toThrow(/zoom.*finite/)
    expect(() => layer.setRadius(Number.POSITIVE_INFINITY)).toThrow(
      /radius.*finite/,
    )
    expect(() => layer.setMaxIntensity(-1)).toThrow(/maxIntensity.*finite/)
    expect(() => layer.setMinOpacity(-0.1)).toThrow(/minOpacity.*between/)
    expect(() => layer.resize(-1, 100)).toThrow(/width.*finite/)
    expect(() => layer.resize(100, Number.NaN)).toThrow(/height.*finite/)

    layer.destroy()
  })
})
