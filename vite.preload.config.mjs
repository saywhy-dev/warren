import { builtinModules } from 'node:module';
import { defineConfig } from 'vite';

const PRELOAD_EXTERNALS = [
  'electron',
  'electron/common',
  'electron/renderer',
  ...builtinModules.flatMap((m) => [m, `node:${m}`]),
];

export default defineConfig({
  build: {
    rollupOptions: {
      external: PRELOAD_EXTERNALS,
    },
  },
});
