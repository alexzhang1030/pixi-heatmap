<script lang="ts">
import { defineComponent, h } from 'vue'

/**
 * Private trust boundary for HTML emitted by the server-side Shiki pipeline.
 * Shiki escapes the source text before producing this static highlight tree.
 */
export default defineComponent({
  name: 'ShikiCodeHtml',
  inheritAttrs: false,
  props: {
    html: {
      type: String,
      required: true,
    },
  },
  setup(props, { attrs }) {
    return () => h('div', { ...attrs, innerHTML: props.html })
  },
})
</script>
