import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import { apiUrlCheckPlugin } from './build-tools/apiUrlCheck.mjs';

export default defineConfig({
  // Production builds stop when the API address is missing, not https, or localhost
  plugins: [react(), apiUrlCheckPlugin({ names: ['VITE_API_URL'], appName: 'admin panel' })],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
  server: {
    port: 5174,
    host: true,
    proxy: {
      '/api': {
        target: 'http://localhost:5000',
        changeOrigin: true,
      },
    },
  },
  build: {
    chunkSizeWarningLimit: 800,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes('node_modules')) {
            if (id.includes('lucide-react')) {
              return 'vendor-icons';
            }
            if (id.includes('react-dom') || id.includes('react-router-dom') || /[/\\]react[/\\]/.test(id)) {
              return 'vendor-core';
            }
            if (id.includes('axios')) {
              return 'vendor-query';
            }
            if (id.includes('recharts') || id.includes('d3-') || id.includes('victory-vendor')) {
              return 'vendor-charts';
            }
          }
        },
      },
    },
  },
});
