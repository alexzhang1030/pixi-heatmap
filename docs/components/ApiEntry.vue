<script setup lang="ts">
defineProps<{
  name: string
  type: string
  defaultValue?: string
}>()
</script>

<template>
  <div class="py-3">
    <p class="text-sm leading-relaxed">
      <code class="font-mono text-[13px] font-medium text-neutral-900 dark:text-neutral-100">{{ name }}</code>
      <code class="ml-2 font-mono text-[13px] text-neutral-500 dark:text-neutral-400">{{ type }}</code>
      <span v-if="defaultValue" class="ml-2 text-neutral-500 dark:text-neutral-400">
        Default is <code class="font-mono text-[13px]">{{ defaultValue }}</code>
      </span>
    </p>
    <p class="mt-1 text-sm leading-relaxed text-neutral-600 dark:text-neutral-400">
      <slot />
    </p>
  </div>
</template>
