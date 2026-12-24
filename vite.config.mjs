import { defineConfig } from 'vite';
import { writeEmbedFont } from './scripts/embed-font.mjs';

export default defineConfig({
  root: 'public',
  publicDir: false,
  plugins: [{ name: 'embed-font', apply: 'build', writeBundle: writeEmbedFont }],
  build: {
    // Vite runs first and cleans the whole release, including obsolete tsc output.
    outDir: '../dist',
    emptyOutDir: true,
    assetsInlineLimit: 0,
    manifest: 'manifest.json',
  },
});
