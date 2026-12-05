import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'

// The Python backend serves /api, /ws, /assets (repo assets/) and /media (data/media/).
const backend = process.env.REPOGALLERY_BACKEND ?? 'http://127.0.0.1:8770'
const here = (p: string) => fileURLToPath(new URL(p, import.meta.url))

export default defineConfig({
  server: {
    port: 5173,
    proxy: {
      '/api': backend,
      '/assets': backend,
      '/media': backend,
      '/ws': { target: backend.replace(/^http/, 'ws'), ws: true },
    },
  },
  build: {
    // keep /assets free for the backend's asset mount
    assetsDir: '_app',
    rollupOptions: {
      input: {
        main: here('./index.html'),
        presenter: here('./presenter.html'),
        login: here('./login.html'),
      },
    },
  },
})
