import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { VitePWA } from 'vite-plugin-pwa'
import path from 'path'

export default defineConfig({
  // Keep dev and production on the same module so the disposal fix runs in both.
  optimizeDeps: { exclude: ['ghostty-web'] },
  plugins: [
    {
      name: 'ghostty-web-dispose',
      enforce: 'pre',
      transform(code, id) {
        if (!id.split('?', 1)[0].endsWith('/ghostty-web/dist/ghostty-web.js')) return
        // In pinned 0.4.0, one document listener is anonymous and the other is
        // removed only if isOpen, which dispose() has already cleared. Both
        // keep ended terminals alive. Recheck these hooks on a package upgrade.
        const fixes = [
          ['document.addEventListener("mousedown", (', 'document.addEventListener("mousedown", this.boundDocumentMouseDown = ('],
          ['this.selectionChangedEmitter.dispose()', 'document.removeEventListener("mousedown", this.boundDocumentMouseDown), this.selectionChangedEmitter.dispose()'],
          ['this.isOpen && typeof document < "u" && document.removeEventListener("mouseup", this.handleMouseUp)',
            'typeof document < "u" && document.removeEventListener("mouseup", this.handleMouseUp)'],
        ]
        for (const [before, after] of fixes) {
          if (code.split(before).length !== 2) this.error('Recheck ghostty-web document listener cleanup')
          code = code.replace(before, after)
        }
        return { code, map: null }
      },
    },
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
