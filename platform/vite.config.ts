import path from 'node:path';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  base: '/backend-basics-docs/',
  plugins: [react()],
  resolve: {
    alias: {
      '@curriculum': path.resolve(__dirname, '../course/curriculum'),
    },
  },
  server: {
    fs: {
      allow: [path.resolve(__dirname, '..')],
    },
  },
});
