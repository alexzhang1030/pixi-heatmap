interface ControllableTicker {
  start(): void
  stop(): void
}

/**
 * Runs a demo ticker only while its canvas is near the viewport and the
 * document is visible. The root margin prewarms the next demo before scroll.
 */
export function bindTickerVisibility(
  element: Element,
  ticker: ControllableTicker,
): () => void {
  let nearViewport = false

  const sync = () => {
    if (nearViewport && document.visibilityState === "visible") {
      ticker.start()
    } else {
      ticker.stop()
    }
  }
  const observer = new IntersectionObserver(
    ([entry]) => {
      nearViewport = entry?.isIntersecting === true
      sync()
    },
    { rootMargin: "200px 0px" },
  )

  ticker.stop()
  observer.observe(element)
  document.addEventListener("visibilitychange", sync)

  return () => {
    observer.disconnect()
    document.removeEventListener("visibilitychange", sync)
  }
}
