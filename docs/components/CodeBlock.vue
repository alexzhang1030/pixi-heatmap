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
</script>

<template>
  <div
    class="code-block overflow-x-auto rounded-xl border border-neutral-200 dark:border-neutral-800"
    v-html="html ?? ''"
  />
</template>
