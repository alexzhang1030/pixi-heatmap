import type { Container, PointData } from "pixi.js"

interface CameraPoint {
  x: number
  y: number
}

type PointerPosition = CameraPoint & {
  id: number
}

export interface InteractionCamera {
  container: Container
  scale: number
  rotation: number
  screenWidth: number
  screenHeight: number
  toWorld(x: number, y: number): CameraPoint
  panBy(dx: number, dy: number): void
  zoomBy(factor: number, x: number, y: number): void
  rotate(delta: number): void
  resize(width: number, height: number): void
  onMoved(callback: () => void): () => void
  destroy(): void
}

interface ManualCameraOptions {
  canvas: HTMLCanvasElement
  container: Container
  screenWidth: number
  screenHeight: number
  initialScale: number
  minScale: number
  maxScale: number
}

function distance(a: CameraPoint, b: CameraPoint): number {
  return Math.hypot(a.x - b.x, a.y - b.y)
}

function midpoint(a: CameraPoint, b: CameraPoint): CameraPoint {
  return {
    x: (a.x + b.x) / 2,
    y: (a.y + b.y) / 2,
  }
}

export function createManualCamera(
  options: ManualCameraOptions,
): InteractionCamera {
  const { canvas, container, minScale, maxScale } = options
  const callbacks = new Set<() => void>()
  const pointers = new Map<number, PointerPosition>()
  let screenWidth = options.screenWidth
  let screenHeight = options.screenHeight

  container.position.set(screenWidth / 2, screenHeight / 2)
  container.scale.set(options.initialScale)

  const emitMoved = () => {
    for (const callback of callbacks) callback()
  }
  const screenPoint = (event: PointerEvent | WheelEvent): CameraPoint => {
    const bounds = canvas.getBoundingClientRect()

    return {
      x: ((event.clientX - bounds.left) / bounds.width) * screenWidth,
      y: ((event.clientY - bounds.top) / bounds.height) * screenHeight,
    }
  }
  const preserveAnchor = (anchor: CameraPoint, transform: () => void): void => {
    const local = container.toLocal(anchor as PointData)

    transform()

    const moved = container.toGlobal(local)

    container.position.x += anchor.x - moved.x
    container.position.y += anchor.y - moved.y
    emitMoved()
  }
  const panBy = (dx: number, dy: number) => {
    container.position.x += dx
    container.position.y += dy
    emitMoved()
  }
  const zoomBy = (factor: number, x: number, y: number) => {
    const nextScale = Math.min(
      maxScale,
      Math.max(minScale, container.scale.x * factor),
    )

    if (nextScale === container.scale.x) return
    preserveAnchor({ x, y }, () => container.scale.set(nextScale))
  }
  const rotate = (delta: number) => {
    preserveAnchor(
      { x: screenWidth / 2, y: screenHeight / 2 },
      () => (container.rotation += delta),
    )
  }
  const onPointerDown = (event: PointerEvent) => {
    if (event.pointerType === "mouse" && event.button !== 1) return

    const point = screenPoint(event)

    pointers.set(event.pointerId, { id: event.pointerId, ...point })
    try {
      canvas.setPointerCapture(event.pointerId)
    } catch {
      // Synthetic browser probes have no native pointer capture target.
    }
    event.preventDefault()
  }
  const onPointerMove = (event: PointerEvent) => {
    const current = pointers.get(event.pointerId)

    if (!current) return

    const next = screenPoint(event)
    const active = [...pointers.values()]

    if (active.length === 1) {
      panBy(next.x - current.x, next.y - current.y)
    } else {
      const other = active.find((pointer) => pointer.id !== event.pointerId)

      if (other) {
        const previousCenter = midpoint(current, other)
        const nextCenter = midpoint(next, other)
        const previousDistance = distance(current, other)
        const nextDistance = distance(next, other)

        panBy(nextCenter.x - previousCenter.x, nextCenter.y - previousCenter.y)
        if (previousDistance > 0 && nextDistance > 0) {
          zoomBy(nextDistance / previousDistance, nextCenter.x, nextCenter.y)
        }
      }
    }

    pointers.set(event.pointerId, { id: event.pointerId, ...next })
    event.preventDefault()
  }
  const releasePointer = (event: PointerEvent) => {
    pointers.delete(event.pointerId)
  }
  const onWheel = (event: WheelEvent) => {
    if (!event.ctrlKey && !event.metaKey) return

    const anchor = screenPoint(event)

    zoomBy(Math.exp(-event.deltaY * 0.0015), anchor.x, anchor.y)
    event.preventDefault()
  }

  canvas.addEventListener("pointerdown", onPointerDown)
  canvas.addEventListener("pointermove", onPointerMove)
  canvas.addEventListener("pointerup", releasePointer)
  canvas.addEventListener("pointercancel", releasePointer)
  canvas.addEventListener("wheel", onWheel, { passive: false })

  return {
    container,
    get scale() {
      return container.scale.x
    },
    get rotation() {
      return container.rotation
    },
    get screenWidth() {
      return screenWidth
    },
    get screenHeight() {
      return screenHeight
    },
    toWorld(x, y) {
      const point = container.toLocal({ x, y } as PointData)

      return { x: point.x, y: point.y }
    },
    panBy,
    zoomBy,
    rotate,
    resize(width, height) {
      container.position.x += (width - screenWidth) / 2
      container.position.y += (height - screenHeight) / 2
      screenWidth = width
      screenHeight = height
      emitMoved()
    },
    onMoved(callback) {
      callbacks.add(callback)

      return () => callbacks.delete(callback)
    },
    destroy() {
      pointers.clear()
      callbacks.clear()
      canvas.removeEventListener("pointerdown", onPointerDown)
      canvas.removeEventListener("pointermove", onPointerMove)
      canvas.removeEventListener("pointerup", releasePointer)
      canvas.removeEventListener("pointercancel", releasePointer)
      canvas.removeEventListener("wheel", onWheel)
    },
  }
}
