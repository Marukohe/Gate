import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { VitePWA } from 'vite-plugin-pwa'
import path from 'path'

export default defineConfig({
  plugins: [
    react(),
    tailwindcss(),
    VitePWA({
      registerType: 'autoUpdate',
      manifest: {
        name: 'Gate',
        short_name: 'Gate',
        description: 'Monitor and continue Codex sessions across servers',
        theme_color: '#ffffff',
        background_color: '#ffffff',
        display: 'standalone',
        icons: [
          { src: '/icon-192.png', sizes: '192x192', type: 'image/png' },
          { src: '/icon-512.png', sizes: '512x512', type: 'image/png' },
        ],
      },
      workbox: {
        cleanupOutdatedCaches: true,
        navigateFallback: '/index.html',
        // File previews/downloads and hashed JS/CSS assets must never receive index.html as a fallback.
        navigateFallbackDenylist: [/^\/api(?:\/|\?|$)/, /^\/ws(?:\/|\?|$)/, /^\/assets(?:\/|\?|$)/],
        // Load the terminal WASM, diagram renderer, math fonts, and on-demand syntax grammars only on first use.
        globIgnores: ['**/TerminalPane-*.js', '**/mermaid.min-*.js', '**/math-plugins-*.js', '**/KaTeX_*.ttf', '**/KaTeX_*.woff', '**/assets/prism/**'],
      },
    }),
  ],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
      '@shared': path.resolve(__dirname, '../server/src'),
    },
  },
  build: {
    rollupOptions: {
      output: {
        chunkFileNames(chunkInfo) {
          const isPrismGrammar = chunkInfo.moduleIds.some((id) =>
            /node_modules\/(?:refractor\/lang|react-syntax-highlighter\/dist\/esm\/languages\/prism)\//.test(id));
          return isPrismGrammar ? 'assets/prism/[name]-[hash].js' : 'assets/[name]-[hash].js';
        },
        manualChunks(id) {
          if (/node_modules\/(react|react-dom|scheduler)\//.test(id)) return 'react';
          if (id.includes('node_modules/@radix-ui/')) return 'ui';
        },
      },
    },
  },
  server: {
    host: '0.0.0.0',
    proxy: {
      // The backend checks the browser's Origin against the requested Host.
      '/api': { target: 'http://localhost:3030', changeOrigin: false },
      '/ws': { target: 'ws://localhost:3030', ws: true, changeOrigin: false }
    }
  }
})
