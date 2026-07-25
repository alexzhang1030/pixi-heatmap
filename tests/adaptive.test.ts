import { describe, expect, it } from "vitest"

import { AdaptiveResolution, RESOLUTION_STEPS } from "../src/adaptive"

function feed(
  controller: AdaptiveResolution,
  frameMs: number,
  frames: number,
): number {
  let scale = controller.scale

  for (let i = 0; i < frames; i++) scale = controller.update(frameMs)

  return scale
}

describe("AdaptiveResolution", () => {
  it("starts at full resolution", () => {
    expect(new AdaptiveResolution().scale).toBe(1)
  })

  it("steps down under sustained slow frames", () => {
    const controller = new AdaptiveResolution({
      downStreakFrames: 8,
      cooldownFrames: 5,
    })

    expect(feed(controller, 40, 8)).toBe(RESOLUTION_STEPS[1])
    expect(feed(controller, 40, 20)).toBe(RESOLUTION_STEPS[2])
  })

  it("does not step past the lowest step", () => {
    const controller = new AdaptiveResolution({
      downStreakFrames: 2,
      cooldownFrames: 1,
    })

    feed(controller, 100, 200)
    expect(controller.scale).toBe(RESOLUTION_STEPS[RESOLUTION_STEPS.length - 1])
  })

  it("ignores a lone slow frame", () => {
    const controller = new AdaptiveResolution()

    feed(controller, 16, 10)
    controller.update(200)
    feed(controller, 16, 50)

    expect(controller.scale).toBe(1)
  })

  it("resets the over-budget streak when frames recover", () => {
    const controller = new AdaptiveResolution({
      downStreakFrames: 4,
      cooldownFrames: 0,
    })

    feed(controller, 40, 3)
    feed(controller, 16, 1)
    feed(controller, 40, 3)

    expect(controller.scale).toBe(1)
  })

  it("steps back up only after a long calm streak", () => {
    const controller = new AdaptiveResolution({
      downStreakFrames: 2,
      cooldownFrames: 2,
      upStreakFrames: 10,
      smoothing: 0.5,
    })

    feed(controller, 50, 20)
    expect(controller.scale).toBeLessThan(1)

    feed(controller, 8, 5)
    const scaleAfterShortCalm = controller.scale

    feed(controller, 8, 20)
    expect(controller.scale).toBeGreaterThan(scaleAfterShortCalm)
  })

  it("holds the step during cooldown", () => {
    const controller = new AdaptiveResolution({
      downStreakFrames: 2,
      cooldownFrames: 30,
    })

    feed(controller, 50, 2)
    expect(controller.scale).toBe(RESOLUTION_STEPS[1])

    feed(controller, 50, 10)
    expect(controller.scale).toBe(RESOLUTION_STEPS[1])
  })

  it("resets to full resolution", () => {
    const controller = new AdaptiveResolution({
      downStreakFrames: 2,
      cooldownFrames: 1,
    })

    feed(controller, 100, 100)
    expect(controller.scale).toBeLessThan(1)

    controller.reset()
    expect(controller.scale).toBe(1)
    expect(controller.step).toBe(0)
  })
})
