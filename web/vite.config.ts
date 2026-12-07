import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  root: __dirname,
  plugins: [react(), tailwindcss()],
  build: {
    outDir: path.resolve(__dirname, '../dist/web'),
    emptyOutDir: true,
    sourcemap: false,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes('node_modules/react') || id.includes('node_modules/scheduler')) {
            return 'vendor-react';
          }
          if (id.includes('node_modules/lucide-react')) {
            return 'vendor-icons';
          }
          return undefined;
        },
      },
    },
  },
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:4318',
        changeOrigin: true,
      },
      '/v1': {
        target: 'http://127.0.0.1:4318',
        changeOrigin: true,
      },
      '/v1beta': {
        target: 'http://127.0.0.1:4318',
        changeOrigin: true,
      },
      '/mcp': {
        target: 'http://127.0.0.1:4318',
        changeOrigin: true,
      },
      '/proxy': {
        target: 'http://127.0.0.1:4318',
        changeOrigin: true,
      },
    },
  },
});
