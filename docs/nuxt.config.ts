import tailwindcss from '@tailwindcss/vite'

export default defineNuxtConfig({
  ssr: false,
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
