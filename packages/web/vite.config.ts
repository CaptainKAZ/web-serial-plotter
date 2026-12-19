import path from 'node:path';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { VitePWA } from 'vite-plugin-pwa';

export default defineConfig({
  base: './',
  publicDir: path.resolve(__dirname, '../../public'),
  plugins: [
    react(),
    tailwindcss(),
    VitePWA({
      registerType: 'autoUpdate',
      includeAssets: ['icons/icon-512x512.png'],
      manifest: {
        name: 'Web Serial & RTT Plotter V3',
        short_name: 'AresPlotter',
        description:
          'High-performance WebSerial & WebUSB/WebHID RTT oscilloscope, AresPlot MCU debugger, XY/XYZ trajectory, FFT spectrum, and WebMCP workbench.',
        theme_color: '#09090b',
        background_color: '#09090b',
        display: 'standalone',
        icons: [
          {
            src: 'icons/icon-512x512.png',
            sizes: '512x512',
            type: 'image/png',
            purpose: 'any maskable',
          },
        ],
      },
      workbox: {
        globPatterns: ['**/*.{js,css,html,ico,png,svg,wasm}'],
        maximumFileSizeToCacheInBytes: 8 * 1024 * 1024,
      },
    }),
  ],
  resolve: {
    alias: {
      '@plotter/core': path.resolve(__dirname, '../core/src'),
      '@plotter/ui/styles.css': path.resolve(__dirname, '../ui/src/index.css'),
      '@plotter/ui': path.resolve(__dirname, '../ui/src'),
    },
  },
  worker: {
    format: 'es',
  },
  assetsInclude: ['**/*.wasm'],
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
});
