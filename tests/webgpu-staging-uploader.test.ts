import { Buffer, BufferUsage, RendererType } from "pixi.js"
import { describe, expect, it } from "vitest"

import {
  WEBGPU_STAGING_RING_SIZE,
  WebgpuStagingUploader,
} from "../src/intensity/webgpu/StagingUploader"

class FakeGpuBuffer {
  readonly bytes: Uint8Array
  mapped: boolean
  destroyed = false

  constructor(size: number, mappedAtCreation = false) {
    this.bytes = new Uint8Array(size)
    this.mapped = mappedAtCreation
  }

  getMappedRange(): ArrayBuffer {
    if (!this.mapped) throw new Error("buffer is not mapped")

    return this.bytes.buffer as ArrayBuffer
  }

  unmap(): void {
    this.mapped = false
  }

  async mapAsync(): Promise<void> {
    await Promise.resolve()
    this.mapped = true
  }

  destroy(): void {
    this.destroyed = true
    this.mapped = false
  }
}

interface FakeCopy {
  source: FakeGpuBuffer
  sourceOffset: number
  destination: FakeGpuBuffer
  destinationOffset: number
  size: number
}

interface FakeBufferDescriptor {
  size: number
  mappedAtCreation?: boolean
}

function createFakeRenderer() {
  const nativeBuffers = new WeakMap<Buffer, FakeGpuBuffer>()
  const submittedCopies: FakeCopy[][] = []
  let fallbackUploads = 0
  const queue = {
    submit: (commands: Array<{ copies: FakeCopy[] }>) => {
      for (const command of commands) {
        submittedCopies.push(command.copies)
        for (const copy of command.copies) {
          copy.destination.bytes.set(
            copy.source.bytes.subarray(
              copy.sourceOffset,
              copy.sourceOffset + copy.size,
            ),
            copy.destinationOffset,
          )
        }
      }
    },
    writeBuffer: (
      destination: FakeGpuBuffer,
      destinationOffset: number,
      source: ArrayBuffer,
      sourceOffset: number,
      size: number,
    ) => {
      fallbackUploads++
      destination.bytes.set(
        new Uint8Array(source, sourceOffset, size),
        destinationOffset,
      )
    },
  }
  const device = {
    queue,
    createBuffer: (descriptor: FakeBufferDescriptor) =>
      new FakeGpuBuffer(descriptor.size, descriptor.mappedAtCreation),
    createCommandEncoder: () => {
      const copies: FakeCopy[] = []

      return {
        copyBufferToBuffer: (
          source: FakeGpuBuffer,
          sourceOffset: number,
          destination: FakeGpuBuffer,
          destinationOffset: number,
          size: number,
        ) => {
          copies.push({
            source,
            sourceOffset,
            destination,
            destinationOffset,
            size,
          })
        },
        finish: () => ({ copies }),
      }
    },
  }
  const renderer = {
    type: RendererType.WEBGPU,
    gpu: { device },
    buffer: {
      getGPUBuffer(buffer: Buffer) {
        let native = nativeBuffers.get(buffer)

        if (!native) {
          native = new FakeGpuBuffer(buffer.descriptor.size)
          nativeBuffers.set(buffer, native)
        }

        return native
      },
    },
  }

  return {
    renderer,
    nativeBuffers,
    submittedCopies,
    get fallbackUploads() {
      return fallbackUploads
    },
  }
}

function createDestination(floatCapacity: number): Buffer {
  return new Buffer({
    data: new Float32Array(floatCapacity),
    usage: BufferUsage.VERTEX | BufferUsage.COPY_DST,
  })
}

describe("WebgpuStagingUploader", () => {
  it("copies a ranged source through a copy-only submission", async () => {
    const fake = createFakeRenderer()
    const uploader = new WebgpuStagingUploader()
    const destination = createDestination(8)
    const source = new Float32Array([10, 20, 30, 40, 50, 60])

    uploader.upload(fake.renderer as never, [
      {
        destination,
        source,
        sourceFloatOffset: 1,
        destinationByteOffset: 8,
        floatCount: 4,
        stagingByteCapacity: 16,
      },
    ])
    await Promise.resolve()
    await Promise.resolve()

    const native = fake.nativeBuffers.get(destination)!

    expect(Array.from(new Float32Array(native.bytes.buffer))).toEqual([
      0, 0, 20, 30, 40, 50, 0, 0,
    ])
    expect(fake.submittedCopies).toHaveLength(1)
    expect(uploader.stats).toMatchObject({
      stagedUploads: 1,
      stagedBytes: 16,
      fallbackUploads: 0,
      ringSlots: 1,
    })

    uploader.destroy()
    destination.destroy()
  })

  it("bounds the ring at four slots and falls back while all are busy", () => {
    const fake = createFakeRenderer()
    const uploader = new WebgpuStagingUploader()
    const destination = createDestination(4)
    const source = new Float32Array([1, 2, 3, 4])

    for (let index = 0; index < WEBGPU_STAGING_RING_SIZE + 1; index++) {
      uploader.upload(fake.renderer as never, [
        {
          destination,
          source,
          sourceFloatOffset: 0,
          destinationByteOffset: 0,
          floatCount: source.length,
          stagingByteCapacity: source.byteLength,
        },
      ])
    }

    expect(uploader.stats).toMatchObject({
      stagedUploads: WEBGPU_STAGING_RING_SIZE,
      fallbackUploads: 1,
      ringSlots: WEBGPU_STAGING_RING_SIZE,
    })
    expect(fake.fallbackUploads).toBe(1)

    uploader.destroy()
    destination.destroy()
  })

  it("rejects an upload outside the destination buffer", () => {
    const fake = createFakeRenderer()
    const uploader = new WebgpuStagingUploader()
    const destination = createDestination(4)
    const source = new Float32Array([1, 2, 3, 4])

    expect(() =>
      uploader.upload(fake.renderer as never, [
        {
          destination,
          source,
          sourceFloatOffset: 0,
          destinationByteOffset: 8,
          floatCount: source.length,
          stagingByteCapacity: source.byteLength,
        },
      ]),
    ).toThrow(/destination range/)

    uploader.destroy()
    destination.destroy()
  })
})
