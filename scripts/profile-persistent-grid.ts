import { performance } from "node:perf_hooks"

import { PersistentGridAccumulator } from "../src/data/persistent-grid.ts"

const pointCount = Number.parseInt(process.argv[2] ?? "1000000", 10)
const cellSize = Number.parseFloat(process.argv[3] ?? "2")
const samples = Number.parseInt(process.argv[4] ?? "12", 10)
const width = 720
const height = 380
const source = new Float32Array(pointCount * 3)

for (let index = 0; index < pointCount; index++) {
  const offset = index * 3
  const angle = (index * 0.618033988749895) % (Math.PI * 2)
  const radius = 12 + ((index * 2654435761) >>> 0) / 0xffffffff * 170

  source[offset] = width / 2 + Math.cos(angle) * radius
  source[offset + 1] = height / 2 + Math.sin(angle) * radius * 0.68
  source[offset + 2] = 1
}

const accumulator = new PersistentGridAccumulator({
  width,
  height,
  cellSize,
})
const rows: Array<{
  addMs: number
  flushMs: number
  nodes: number
}> = []

for (let sample = 0; sample < samples + 3; sample++) {
  const addStart = performance.now()

  accumulator.addRaw(source, pointCount)
  const flushStart = performance.now()
  const delta = accumulator.flushDelta()
  const end = performance.now()

  if (sample >= 3) {
    rows.push({
      addMs: flushStart - addStart,
      flushMs: end - flushStart,
      nodes: delta.count,
    })
  }
}

function summarize(key: "addMs" | "flushMs") {
  const values = rows
    .map((row) => row[key])
    .sort((left, right) => left - right)
  const median = values[Math.floor(values.length / 2)]!

  return {
    median,
    p90: values[Math.min(values.length - 1, Math.floor(values.length * 0.9))],
    min: values[0],
    max: values.at(-1),
  }
}

console.log(
  JSON.stringify(
    {
      pointCount,
      cellSize,
      samples,
      activeNodes: accumulator.count,
      capacity: accumulator.capacity,
      retainedMiB: accumulator.memoryBytes / 1024 / 1024,
      add: summarize("addMs"),
      flush: summarize("flushMs"),
      throughput:
        pointCount /
        (summarize("addMs").median / 1000),
    },
    null,
    2,
  ),
)
