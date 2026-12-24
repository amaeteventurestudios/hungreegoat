import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { fileURLToPath } from 'node:url'

// Builds into ../static, which hgc/main.py serves. Everything under static/app has a hash in
// its name, so browsers keep it for a year and only fetch what changed.
export default defineConfig({
  base: '/',
  plugins: [react(), tailwindcss()],
  resolve: { alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) } },
  build: { outDir: '../static', assetsDir: 'app', emptyOutDir: true, assetsInlineLimit: 0 },
  server: { proxy: { '/api': { target: process.env.HGC_API ?? 'http://127.0.0.1:18777', ws: true } } },
})
