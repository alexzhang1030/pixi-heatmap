<script setup lang="ts">
const props = withDefaults(
  defineProps<{
    code: string
    lang?: string
    twoslash?: boolean
  }>(),
  { lang: 'ts', twoslash: false },
)

// djb2 — only needs to be unique among the handful of static samples.
function hashKey(code: string): string {
  let h = 5381
  for (let i = 0; i < code.length; i++) h = ((h << 5) + h + code.charCodeAt(i)) | 0
  return (h >>> 0).toString(36)
}

// Highlighted on the server (twoslash needs the TS compiler + node_modules);
// the result rides the payload, so the client never re-runs it.
const { data: html } = await useAsyncData(`code-${hashKey(props.code)}`, async () => {
  if (!import.meta.server) return ''
  const { highlightCode } = await import('~/utils/highlighter')
  return highlightCode(props.code, props.lang, props.twoslash)
})

// The twoslash popup is pure-CSS hover and always opens downward; when the
// hovered identifier sits near the block's bottom it covers the code below.
// Measure on hover and flip the popup above the line when it doesn't fit.
const root = ref<HTMLElement>()

function onHover(event: MouseEvent) {
  const hover = (event.target as HTMLElement).closest?.('.twoslash-hover')
  if (!hover || !root.value) return
  const popup = hover.querySelector<HTMLElement>('.twoslash-popup-container')
  if (!popup) return
  popup.classList.remove('twoslash-popup-above')
  popup.style.maxHeight = ''
  popup.style.overflowY = ''
  // Reading rects forces layout with the hover styles already applied, so the
  // flip class lands before paint — no one-frame flash in the wrong place.
  const popupRect = popup.getBoundingClientRect()
  const blockRect = root.value.getBoundingClientRect()
  const hoverRect = hover.getBoundingClientRect()
  if (popupRect.bottom <= blockRect.bottom) return // fits below, keep default
  const spaceAbove = hoverRect.top - blockRect.top
  const spaceBelow = blockRect.bottom - hoverRect.bottom
  if (spaceAbove <= spaceBelow) return // no better side, stay below
  popup.classList.add('twoslash-popup-above')
  // Taller than the space above: cap it and let the popup scroll, VS Code-style.
  if (popupRect.height > spaceAbove) {
    popup.style.maxHeight = `${Math.max(spaceAbove - 8, 120)}px`
    popup.style.overflowY = 'auto'
  }
}
</script>

<template>
  <div
    ref="root"
    class="code-block overflow-x-auto rounded-xl border border-neutral-200 dark:border-neutral-800"
    @mouseover="onHover"
    v-html="html ?? ''"
  />
</template>
