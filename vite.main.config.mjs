import { builtinModules } from 'node:module';
import { defineConfig } from 'vite';

const MAIN_EXTERNALS = [
  'electron',
  'electron/common',
  'electron/main',
  ...builtinModules.flatMap((m) => [m, `node:${m}`]),
];

export default defineConfig({
  resolve: {
    conditions: ['node'],
    mainFields: ['module', 'jsnext:main', 'jsnext'],
  },
  build: {
    rollupOptions: {
      external: MAIN_EXTERNALS,
    },
  },
});
