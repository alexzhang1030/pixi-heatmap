import { BufferUsage, DOMAdapter, RendererType } from "pixi.js"
import { describe, expect, it } from "vitest"

import {
  IntensityPass,
  INSTANCE_CHUNK_SIZE,
  IOS_INSTANCE_CHUNK_SIZE,
  preferredInstanceChunkSize,
} from "../src/intensity/IntensityPass"

DOMAdapter.set({
  ...DOMAdapter.get(),
  createCanvas: () => ({ getContext: () => null }),
} as never)

describe("preferredInstanceChunkSize", () => {
  it("uses large instanced draws on desktop", () => {
    expect(
      preferredInstanceChunkSize({
        userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
        platform: "MacIntel",
        maxTouchPoints: 0,
      }),
    ).toBe(INSTANCE_CHUNK_SIZE)
  })

  it("keeps the WebKit-safe chunk size on iOS and iPad desktop mode", () => {
    expect(
      preferredInstanceChunkSize({
        userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 16_6 like Mac OS X)",
      }),
    ).toBe(IOS_INSTANCE_CHUNK_SIZE)
    expect(
      preferredInstanceChunkSize({
        userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
        platform: "MacIntel",
        maxTouchPoints: 5,
      }),
    ).toBe(IOS_INSTANCE_CHUNK_SIZE)
  })
})

describe("IntensityPass buffer sizing", () => {
  it("keeps 150k desktop instances in one draw-sized chunk", () => {
    const pass = new IntensityPass(INSTANCE_CHUNK_SIZE)
    const points = new Float32Array(150_000 * 3)

    pass.write(points, 150_000, 0, 149_999)

    const chunks = Reflect.get(pass, "_chunks") as Array<{
      data: Float32Array
      mesh: { geometry: { instanceCount: number } }
    }>

    expect(chunks).toHaveLength(1)
    expect(chunks[0]!.mesh.geometry.instanceCount).toBe(150_000)
    expect(chunks[0]!.data.length / 3).toBe(262_144)
    pass.destroy()
  })

  it("keeps one million desktop splats in one draw", () => {
    const pass = new IntensityPass(INSTANCE_CHUNK_SIZE)
    const points = new Float32Array(1_000_000 * 3)

    pass.write(points, 1_000_000, 0, 999_999)

    const chunks = Reflect.get(pass, "_chunks") as Array<{
      buffer: { descriptor: { usage: number } }
      mesh: { geometry: { instanceCount: number } }
    }>

    expect(chunks).toHaveLength(1)
    expect(chunks[0]!.mesh.geometry.instanceCount).toBe(1_000_000)
    expect(chunks[0]!.buffer.descriptor.usage & BufferUsage.STORAGE).toBe(
      BufferUsage.STORAGE,
    )
    pass.destroy()
  })

  it("shrinks a master buffer after a large replacement", () => {
    const pass = new IntensityPass(INSTANCE_CHUNK_SIZE)

    pass.write(new Float32Array(150_000 * 3), 150_000, 0, 149_999)
    pass.write(new Float32Array(1_000 * 3), 1_000, 0, 999)

    const chunks = Reflect.get(pass, "_chunks") as Array<{
      data: Float32Array
    }>

    expect(chunks).toHaveLength(1)
    expect(chunks[0]!.data.length / 3).toBe(1_024)
    pass.destroy()
  })

  it("flushes queued ranges into stable WebGL buffers", () => {
    const pass = new IntensityPass(512)
    const points = new Float32Array([10, 20, 1, 30, 40, 2])

    pass.write(points, 2, 0, 1)
    pass.upload({ type: RendererType.WEBGL } as never)

    const chunks = Reflect.get(pass, "_chunks") as Array<{
      data: Float32Array
    }>

    expect(Array.from(chunks[0]!.data.subarray(0, points.length))).toEqual(
      Array.from(points),
    )

    points.set([35, 45, 3], 3)
    pass.write(points, 2, 1, 1)
    pass.upload({ type: RendererType.WEBGL } as never)

    expect(Array.from(chunks[0]!.data.subarray(0, points.length))).toEqual(
      Array.from(points),
    )
    pass.destroy()
  })
})
