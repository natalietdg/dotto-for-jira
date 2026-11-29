import { defineConfig } from 'vite';

// Everything bundles into dist/ as same-origin files: Forge Custom UI allows no external scripts or styles.
export default defineConfig({
  base: './',
  build: { outDir: 'dist', emptyOutDir: true, target: 'es2022' },
  server: { fs: { allow: ['..', '../..'] } }, // csv.js lives in the Forge function's folder
});
