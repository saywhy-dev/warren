import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MAX_AGENTS_BYTES, validateDocContracts } from '../scripts/check-doc-contracts.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');

function writeFixtureFile(rootDir: string, relPath: string, content: string): void {
  const fullPath = path.join(rootDir, relPath);
  mkdirSync(path.dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, content, 'utf8');
}

function createMinimalValidFixture(): string {
  const rootDir = mkdtempSync(path.join(os.tmpdir(), 'warren-doc-contracts-'));
  writeFixtureFile(
    rootDir,
    'src/main/ui/layer-order.ts',
    "export const LAYER_SLOTS = ['below', 'page', 'pageSecondary', 'devtools', 'shield', 'splitter', 'overlay'] as const;\n",
  );
  writeFixtureFile(
    rootDir,
    'src/shared/skin.ts',
    [
      'export const SKIN_COLOR_KEYS = [',
      "  'canvas', 'frame', 'sidebar', 'surface', 'text', 'textMuted',",
      "  'border', 'accent', 'accentForeground', 'success', 'warning', 'danger',",
      '] as const;',
      '',
    ].join('\n'),
  );
  writeFixtureFile(
    rootDir,
    'bin/commands.mjs',
    [
      'export const SUBS = {',
      "  env: ['list', 'start'],",
      '};',
      "export const TOP_LEVEL = ['help', 'methods', 'call'];",
      '',
    ].join('\n'),
  );
  writeFixtureFile(
    rootDir,
    'docs/ui-design-language.md',
    [
      '# Design Language',
      '- 12 色派生引擎',
      '- 色键：`frame`、`canvas`、`sidebar`、`surface`、`border`、`text`、`textMuted`、`accent`、`accentForeground`、`success`、`warning`、`danger`。',
      '- 7 层原生视图栈：`below → page → pageSecondary → devtools → shield → splitter → overlay`',
      '',
    ].join('\n'),
  );
  writeFixtureFile(rootDir, 'docs/README.md', '# Docs\n\n使用 `warren help` 与 `ui-design-language.md`。\n');
  writeFixtureFile(
    rootDir,
    'AGENTS.md',
    [
      '# AGENTS',
      '- 7 层原生视窗槽位：`below → page → pageSecondary → devtools → shield → splitter → overlay`',
      '- 基础几何使用标准圆弧圆角（Standard Circular Arcs，不使用 superellipse）。',
      '- 皮肤层为 4 套内置双模皮肤（共 8 组色板）× 12 色键（`SKIN_COLOR_KEYS`：`canvas`、`frame`、`sidebar`、`surface`、`text`、`textMuted`、`border`、`accent`、`accentForeground`、`success`、`warning`、`danger`）。',
      '- 引用 `docs/README.md` 与 `bin/commands.mjs`。',
      '',
    ].join('\n'),
  );
  return rootDir;
}

function withFixture(fn: (rootDir: string) => void): void {
  const rootDir = createMinimalValidFixture();
  try {
    fn(rootDir);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
}

test('当前仓库文档契约校验全绿', () => {
  const result = validateDocContracts({ rootDir: REPO_ROOT });
  assert.equal(result.ok, true, result.errors.join('\n'));
  assert.ok(
    result.stats.agentsBytes <= MAX_AGENTS_BYTES,
    `AGENTS.md 实际 ${result.stats.agentsBytes} bytes，应 <= ${MAX_AGENTS_BYTES}`,
  );
  assert.equal(result.stats.layerSlotCount, 7);
  assert.equal(result.stats.skinColorKeyCount, 12);
});

test('负控 1：AGENTS.md 超过 20,000 字节必报错', () => {
  withFixture((rootDir) => {
    const base = readFileSync(path.join(rootDir, 'AGENTS.md'), 'utf8');
    writeFixtureFile(rootDir, 'AGENTS.md', `${base}\n${'a'.repeat(MAX_AGENTS_BYTES)}`);
    const result = validateDocContracts({ rootDir });
    assert.equal(result.ok, false);
    assert.ok(
      result.errors.some((err) => err.includes(`${MAX_AGENTS_BYTES}`)),
      `预期包含字节上限报错，实际: ${result.errors.join('; ')}`,
    );
  });
});

test('负控 2：AGENTS.md 混入旧 "5 层原生视窗栈" 或强制 "superellipse(1.5)" 必报错', () => {
  withFixture((rootDir) => {
    const base = readFileSync(path.join(rootDir, 'AGENTS.md'), 'utf8');
    writeFixtureFile(
      rootDir,
      'AGENTS.md',
      `${base}\n- ui/：5 层原生视窗栈\n- chrome 必须带 corner-shape: superellipse(1.5)\n`,
    );
    const result = validateDocContracts({ rootDir });
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((err) => err.includes('5 层原生视窗')));
    assert.ok(result.errors.some((err) => err.includes('superellipse(1.5)')));
  });
});

test('负控 3：LAYER_SLOTS 新增第 8 层但文档未同步必报错', () => {
  withFixture((rootDir) => {
    writeFixtureFile(
      rootDir,
      'src/main/ui/layer-order.ts',
      "export const LAYER_SLOTS = ['below', 'page', 'pageSecondary', 'devtools', 'shield', 'splitter', 'overlay', 'floating'] as const;\n",
    );
    const result = validateDocContracts({ rootDir });
    assert.equal(result.ok, false);
    assert.ok(
      result.errors.some((err) => err.includes('LAYER_SLOTS') && err.includes('8')),
      `预期包含 LAYER_SLOTS 不一致报错，实际: ${result.errors.join('; ')}`,
    );
  });
});

test('负控 4：SKIN_COLOR_KEYS 改动键数但文档未同步必报错', () => {
  withFixture((rootDir) => {
    writeFixtureFile(
      rootDir,
      'src/shared/skin.ts',
      [
        'export const SKIN_COLOR_KEYS = [',
        "  'canvas', 'frame', 'sidebar', 'surface', 'text', 'textMuted',",
        "  'border', 'accent', 'accentForeground', 'success', 'warning', 'danger', 'info',",
        '] as const;',
        '',
      ].join('\n'),
    );
    const result = validateDocContracts({ rootDir });
    assert.equal(result.ok, false);
    assert.ok(
      result.errors.some((err) => err.includes('SKIN_COLOR_KEYS') && err.includes('13')),
      `预期包含 SKIN_COLOR_KEYS 不一致报错，实际: ${result.errors.join('; ')}`,
    );
  });
});

test('负控 5：SKIN_COLOR_KEYS 数量不变（仍为 12）但改了一个键名也必报错', () => {
  withFixture((rootDir) => {
    writeFixtureFile(
      rootDir,
      'src/shared/skin.ts',
      [
        'export const SKIN_COLOR_KEYS = [',
        "  'canvas', 'frame', 'sidebar', 'surface', 'text', 'textMuted',",
        "  'border', 'accent', 'accentForeground', 'success', 'warning', 'error',",
        '] as const;',
        '',
      ].join('\n'),
    );
    const result = validateDocContracts({ rootDir });
    assert.equal(result.ok, false);
    assert.ok(
      result.errors.some((err) => err.includes('SKIN_COLOR_KEYS') && err.includes('error') && err.includes('danger')),
      `预期包含键名集合不一致报错（含 error 与 danger），实际: ${result.errors.join('; ')}`,
    );
  });
});
