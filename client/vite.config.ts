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
          // Rename a file when its picture changes: browsers and installed apps keep icons by URL.
          { src: '/cat-icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
          { src: '/cat-icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
          { src: '/cat-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
        ],
      },
      workbox: {
        navigateFallback: '/index.html',
        // File previews/downloads are server responses, including when opened as a new page.
        navigateFallbackDenylist: [/^\/api(?:\/|\?|$)/, /^\/ws(?:\/|\?|$)/],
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
