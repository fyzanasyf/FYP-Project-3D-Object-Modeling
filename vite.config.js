import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';
import { VitePWA } from 'vite-plugin-pwa';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// Runs the Express API inside the Vite dev server, so `npm run dev` starts everything on one port.
function apiDevServer() {
  return {
    name: 'voxa-api-dev',
    apply: 'serve',
    async configureServer(server) {
      const env = loadEnv(server.config.mode, process.cwd(), '');
      for (const [k, v] of Object.entries(env)) if (process.env[k] === undefined) process.env[k] = v;
      const { default: app } = await import(pathToFileURL(path.resolve('server/app.js')).href);
      server.middlewares.use((req, res, next) => (req.url.startsWith('/api') ? app(req, res, next) : next()));
    },
  };
}

export default defineConfig({
  plugins: [
    apiDevServer(),
    react(),
    VitePWA({
      registerType: 'autoUpdate',
      includeAssets: ['favicon.svg', 'apple-touch-icon.png'],
      manifest: {
        name: 'Voxa · 3D Scan Studio',
        short_name: 'Voxa',
        description: 'Capture, process, measure and view 3D scans in AR.',
        theme_color: '#101820',
        background_color: '#101820',
        display: 'standalone',
        orientation: 'portrait',
        start_url: '/',
        scope: '/',
        icons: [
          { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png' },
          { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png' },
          { src: '/icons/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
        ],
      },
      workbox: {
        globPatterns: ['**/*.{js,css,html,svg,png,woff2}'],
        globIgnores: ['**/ort-*.wasm', '**/*.wasm'],
        maximumFileSizeToCacheInBytes: 8 * 1024 * 1024,
        navigateFallback: '/index.html',
        navigateFallbackDenylist: [/^\/api\//],
      },
    }),
  ],
  worker: { format: 'es' },
  optimizeDeps: { exclude: ['@huggingface/transformers'] },
  build: {
    target: 'es2020',
    chunkSizeWarningLimit: 1500,
  },
  server: { host: true, port: 5173 },
});
