<script setup lang="ts">
defineProps<{
  code: string
  lang?: string
}>()
</script>

<template>
  <div
    class="overflow-x-auto rounded-xl border border-neutral-200 bg-neutral-100 dark:border-neutral-800 dark:bg-neutral-900"
  >
    <pre class="p-4 text-[13px] leading-relaxed text-neutral-800 dark:text-neutral-200"><code>{{ code }}</code></pre>
  </div>
</template>
