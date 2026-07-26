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
      meta: [
        { name: 'description', content: 'Blended GPU heatmap layer for PixiJS v8 — 500k points at 60fps, WebGL + WebGPU.' },
        { name: 'viewport', content: 'width=device-width, initial-scale=1' },
      ],
    },
  },
})
