import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import {defineConfig} from 'vite';

const API_PROXY_TARGET = process.env.VITE_API_TARGET || 'http://127.0.0.1:8001';

export default defineConfig(() => {
  return {
    plugins: [react(), tailwindcss()],
    resolve: {
      alias: {
        '@': path.resolve(import.meta.dirname, '.'),
      },
    },
    server: {
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      // Do not modify—file watching is disabled to prevent flickering during agent edits.
      hmr: process.env.DISABLE_HMR !== 'true',
      // Disable file watching when DISABLE_HMR is true to save CPU during agent edits.
      watch: process.env.DISABLE_HMR === 'true' ? null : {},
      proxy: {
        '/cluster': {target: API_PROXY_TARGET, changeOrigin: true},
        '/status': {target: API_PROXY_TARGET, changeOrigin: true},
        '/events': {target: API_PROXY_TARGET, changeOrigin: true},
        '/dispatch': {target: API_PROXY_TARGET, changeOrigin: true},
        '/release': {target: API_PROXY_TARGET, changeOrigin: true},
        '/state': {target: API_PROXY_TARGET, changeOrigin: true},
        '/admin': {target: API_PROXY_TARGET, changeOrigin: true},
      },
    },
  };
});
