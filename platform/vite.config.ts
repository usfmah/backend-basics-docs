import path from 'node:path';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  base: '/backend-basics-docs/',
  plugins: [react()],
  resolve: {
    alias: {
      '@content': path.resolve(__dirname, '../course/content'),
    },
  },
  server: {
    fs: {
      allow: [path.resolve(__dirname, '..')],
    },
  },
});
