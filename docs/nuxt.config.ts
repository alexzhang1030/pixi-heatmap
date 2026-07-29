import tailwindcss from '@tailwindcss/vite'

export default defineNuxtConfig({
  ssr: true,
  future: {
    compatibilityVersion: 5,
  },
  devtools: { enabled: false },
  compatibilityDate: '2026-07-25',
  modules: ['@nuxtjs/color-mode'],
  css: ['~/assets/css/main.css'],
  vite: {
    plugins: [tailwindcss()],
  },
  colorMode: {
    classSuffix: '',
    // follow the OS until the visitor picks a side with the toggle
    preference: 'system',
    fallback: 'light',
  },
  app: {
    head: {
      title: 'pixi-heatmap — Blended GPU heatmaps for PixiJS v8',
      link: [
        { rel: 'icon', type: 'image/png', sizes: '512x512', href: '/icon.png' },
        { rel: 'apple-touch-icon', sizes: '192x192', href: '/icon-192.png' },
        { rel: 'shortcut icon', href: '/favicon.ico' },
      ],
      meta: [
        { name: 'description', content: 'Smooth GPU heatmaps for PixiJS v8 — one code path for WebGL + WebGPU, from static datasets to extreme streaming workloads.' },
        { name: 'viewport', content: 'width=device-width, initial-scale=1' },
        { property: 'og:title', content: 'pixi-heatmap — Blended GPU heatmaps for PixiJS v8' },
        { property: 'og:description', content: 'Smooth GPU heatmaps for PixiJS v8 — one code path for WebGL + WebGPU, from static datasets to extreme streaming workloads.' },
        { property: 'og:image', content: '/icon.png' },
      ],
    },
  },
})
