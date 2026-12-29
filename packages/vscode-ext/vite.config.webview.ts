import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Vite build configuration for the standalone VS Code Webview UI bundle.
 * Outputs to `media/plotter/` with relative `./` asset paths so the host
 * can rewrite URLs cleanly via `webview.asWebviewUri(...)`.
 */
export default defineConfig({
  root: __dirname,
  base: './',
  define: { __PLOTTER_HARDWARE_ONLY__: 'true' },
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      '@plotter/ui': path.resolve(__dirname, '../ui/src'),
      '@plotter/core': path.resolve(__dirname, '../core/src'),
    },
  },
  worker: {
    format: 'es',
  },
  assetsInclude: ['**/*.wasm'],
  build: {
    outDir: path.resolve(__dirname, 'media/plotter'),
    emptyOutDir: true,
    sourcemap: false,
    assetsInlineLimit: 65536,
    rollupOptions: {
      input: path.resolve(__dirname, 'webview.html'),
      output: {
        entryFileNames: 'assets/[name].js',
        chunkFileNames: 'assets/[name].js',
        assetFileNames: 'assets/[name].[ext]',
      },
    },
  },
});
