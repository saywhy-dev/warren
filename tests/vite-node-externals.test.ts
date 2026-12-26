import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import mainConfig from '../vite.main.config.mjs';
import preloadConfig from '../vite.preload.config.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');

function getExternalList(config: { build?: { rollupOptions?: { external?: unknown } } }, label: string): string[] {
  const external = config.build?.rollupOptions?.external;
  assert.ok(Array.isArray(external), `${label} 的 build.rollupOptions.external 必须是数组`);
  return external.filter((item): item is string => typeof item === 'string');
}

void test('vite.main.config.mjs 与 vite.preload.config.mjs 外部化 Electron 与裸/node: 内置模块', () => {
  const mainExternal = getExternalList(mainConfig, 'vite.main.config.mjs');
  for (const name of [
    'electron',
    'electron/common',
    'electron/main',
    'os',
    'fs',
    'fs/promises',
    'path',
    'node:os',
    'node:fs/promises',
  ]) {
    assert.ok(mainExternal.includes(name), `vite.main.config.mjs 缺少 external: ${name}`);
  }
  const mainConditions = mainConfig.resolve?.conditions;
  assert.ok(
    Array.isArray(mainConditions) && mainConditions.includes('node'),
    'vite.main.config.mjs resolve.conditions 必须包含 node',
  );
  const mainFields = mainConfig.resolve?.mainFields;
  assert.ok(
    Array.isArray(mainFields) && ['module', 'jsnext:main', 'jsnext'].every((field) => mainFields.includes(field)),
    'vite.main.config.mjs resolve.mainFields 必须包含 module, jsnext:main, jsnext',
  );

  const preloadExternal = getExternalList(preloadConfig, 'vite.preload.config.mjs');
  for (const name of [
    'electron',
    'electron/common',
    'electron/renderer',
    'os',
    'fs',
    'fs/promises',
    'path',
    'node:os',
    'node:fs/promises',
  ]) {
    assert.ok(preloadExternal.includes(name), `vite.preload.config.mjs 缺少 external: ${name}`);
  }
});

void test('tests/e2e/e2e-harness.mjs buildNodeTarget 对齐 Node 内置模块 external 与 conditions', () => {
  const harnessSrc = readFileSync(path.join(REPO_ROOT, 'tests', 'e2e', 'e2e-harness.mjs'), 'utf8');
  assert.match(harnessSrc, /import\s*\{[^}]*\bbuiltinModules\b[^}]*\}\s*from\s*'node:module';/);
  assert.match(harnessSrc, /conditions:\s*\['node'\]/);
  assert.match(harnessSrc, /'electron\/common'/);
  assert.match(harnessSrc, /'electron\/main'/);
  assert.match(harnessSrc, /'electron\/renderer'/);
  assert.match(harnessSrc, /builtinModules\.flatMap\(\(m\)\s*=>\s*\[m,\s*`node:\$\{m\}`\]\)/);
});
