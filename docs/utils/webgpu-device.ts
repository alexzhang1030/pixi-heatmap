export interface ExternalGpu {
  adapter: GPUAdapter
  device: GPUDevice
}

export async function createHighPrecisionGpu(): Promise<ExternalGpu> {
  const adapter = await navigator.gpu?.requestAdapter({
    powerPreference: 'high-performance',
  })

  if (!adapter) {
    throw new Error('WebGPU adapter is unavailable')
  }

  const preferredFeatures = [
    'texture-compression-bc',
    'texture-compression-astc',
    'texture-compression-etc2',
    'float32-blendable',
    'float32-filterable',
  ] as const
  const requiredFeatures = preferredFeatures.filter((feature) =>
    adapter.features.has(feature),
  )
  const device = await adapter.requestDevice({ requiredFeatures })

  return { adapter, device }
}
