import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  LAYERED_AGENTS_SPECS,
  MAX_AGENTS_BYTES,
  MAX_HANDOFF_LINES,
  validateDocContracts,
} from '../scripts/check-doc-contracts.mjs';
import { PRIVACY_SKIP_FILES } from '../scripts/lib/doc-agents-contracts.mjs';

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
    'src/shared/permissions.ts',
    [
      'export const PERMISSIONS = [',
      "  'environment.read',",
      "  'browser.dom.read',",
      "  'browser.screenshot',",
      "  'browser.navigate',",
      "  'vault.fill',",
      '] as const;',
      '',
    ].join('\n'),
  );
  writeFixtureFile(
    rootDir,
    'bin/commands.mjs',
    [
      'export const SUBS = {',
      "  env: ['list', 'create', 'start', 'finish'],",
      "  browser: ['open', 'snapshot'],",
      '};',
      "export const TOP_LEVEL = ['help', 'methods', 'call'];",
      "const GLOBAL_FLAGS = new Set(['json', 'help', 'h', 'version', 'v', 'lease', 'space']);",
      "const SKILL_FLAGS = new Set(['skill', 'full', 'base-only', 'plugin', 'json', 'help', 'h']);",
      'const GROUP_FLAGS = {',
      "  env: new Set(['start-url', 'group']),",
      "  browser: new Set(['read', 'interactive']),",
      '  call: new Set([]),',
      '};',
      '',
    ].join('\n'),
  );
  writeFixtureFile(
    rootDir,
    'src/main/rpc/env.ts',
    [
      'export const envRpcEndpoints = {',
      "  'env.list': {",
      "    kind: 'read',",
      "    summary: 'list',",
      '  },',
      "  'env.create': {",
      "    kind: 'change',",
      "    summary: 'create',",
      '  },',
      '};',
      '',
    ].join('\n'),
  );
  writeFixtureFile(
    rootDir,
    'src/main/rpc/browser.ts',
    [
      'export const browserRpcEndpoints = {',
      "  'browser.snapshot': {",
      "    kind: 'read',",
      "    summary: 'snapshot',",
      '  },',
      '};',
      '',
    ].join('\n'),
  );
  writeFixtureFile(
    rootDir,
    'src/main/rpc/system.ts',
    [
      'export const systemRpcEndpoints = {',
      '  ping: {',
      "    kind: 'read',",
      "    summary: 'ping',",
      '  },',
      "  'system.handshake': {",
      "    kind: 'read',",
      "    summary: 'handshake',",
      '  },',
      '};',
      '',
    ].join('\n'),
  );
  writeFixtureFile(
    rootDir,
    'src/renderer/features/settings/settings-registry.ts',
    [
      'export const BUILTIN_SECTION_TITLES = {',
      "  general: '通用与外观',",
      '};',
      'export const SETTINGS_CONTROL_REGISTRY = [',
      '  {',
      "    id: 'general.theme',",
      "    section: 'general',",
      "    title: '外观模式',",
      "    description: 'desc',",
      '    aliases: [],',
      '  },',
      '  {',
      "    id: 'general.env-overrides',",
      "    section: 'general',",
      "    title: '环境变量',",
      "    description: 'desc',",
      '    aliases: [],',
      '    optional: true,',
      '  },',
      '];',
      '',
    ].join('\n'),
  );
  writeFixtureFile(
    rootDir,
    'src/renderer/features/settings/general-panel.tsx',
    [
      "const THEME_META = getSettingMeta('general.theme');",
      "const ENV_OVERRIDES_META = getSettingMeta('general.env-overrides');",
      'export function GeneralPanel() {',
      '  return <div data-setting-id={THEME_META.id}><span data-setting-id={ENV_OVERRIDES_META.id} /></div>;',
      '}',
      '',
    ].join('\n'),
  );
  writeFixtureFile(
    rootDir,
    '.github/workflows/ci.yml',
    [
      'jobs:',
      '  package-macos:',
      '    steps:',
      '      - name: Check signing secrets',
      "        if: startsWith(github.ref, 'refs/tags/v')",
      '        run: |',
      '          for var in APPLE_ID APPLE_APP_SPECIFIC_PASSWORD APPLE_TEAM_ID; do',
      '            [ -n "${!var:-}" ] || exit 1',
      '          done',
      '      - name: Verify signature',
      "        if: startsWith(github.ref, 'refs/tags/v')",
      '        run: |',
      '          codesign --verify --deep --strict out/Warren.app',
      '          xcrun stapler validate out/Warren.dmg',
      '          spctl -a -t exec -vv out/Warren.app',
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
  writeFixtureFile(rootDir, 'docs/README.md', '# Docs\n\n使用 `warren help` 与 [设计规范](ui-design-language.md)。\n');
  writeFixtureFile(
    rootDir,
    'docs/HANDOFF.md',
    [
      '# HANDOFF',
      '',
      '- **7 层原生视窗槽位**：`below → page → pageSecondary → devtools → shield → splitter → overlay`',
      '- **4 套内置双模皮肤（8 组色板）× 12 色键**（`canvas`、`frame`、`sidebar`、`surface`、`text`、`textMuted`、`border`、`accent`、`accentForeground`、`success`、`warning`、`danger`）',
      '',
      '参见 [历史](archive/HANDOFF-HISTORY-2026-Q4.md)。',
      '',
    ].join('\n'),
  );
  writeFixtureFile(rootDir, 'docs/archive/HANDOFF-HISTORY-2026-Q4.md', '# Archive\n\nhistory entry\n');
  writeFixtureFile(rootDir, 'docs/RELEASE.md', '# Release\n\n运行 `warren --version` 与 [交接](HANDOFF.md)。\n');
  writeFixtureFile(
    rootDir,
    'docs/WARREN-TRUST-AND-DELIVERY-PLAN-2026-12-25.md',
    '# Plan\n\n参见 [HANDOFF](HANDOFF.md)。\n',
  );
  writeFixtureFile(
    rootDir,
    'README.zh-CN.md',
    [
      '# Warren',
      '参见 [交接](docs/HANDOFF.md)。',
      '权限：`browser.dom.read`、`browser.navigate`、`host.browser.read`。',
      '```bash',
      'warren env create quickstart --start-url=warren://newtab',
      'warren browser open quickstart warren://newtab --read',
      'warren call env.create',
      '```',
      '',
    ].join('\n'),
  );
  writeFixtureFile(
    rootDir,
    'README.md',
    [
      '# Warren',
      'See [Handoff](docs/HANDOFF.md).',
      'Use `browser.snapshot` and `system.handshake`.',
      '```bash',
      'warren env list --json',
      '```',
      '',
    ].join('\n'),
  );
  writeFixtureFile(
    rootDir,
    'skills/warren/SKILL.md',
    ['# Skill', '```bash', 'warren --skill --full', '```', ''].join('\n'),
  );
  writeFixtureFile(
    rootDir,
    'package.json',
    JSON.stringify({
      name: 'fixture',
      scripts: {
        check: 'echo ok',
        'check:docs': 'echo ok',
        'test:unit': 'echo ok',
        'test:ui': 'echo ok',
      },
    }),
  );
  writeFixtureFile(
    rootDir,
    'AGENTS.md',
    [
      '# AGENTS',
      '- 引用 `docs/README.md` 与 `bin/commands.mjs`，校验 `npm run check:docs`。',
      '- [main](src/main/AGENTS.md)',
      '- [renderer](src/renderer/AGENTS.md)',
      '- [bin](bin/AGENTS.md)',
      '- [plugins](plugins/AGENTS.md)',
      '- [tests](tests/AGENTS.md)',
      '',
    ].join('\n'),
  );
  writeFixtureFile(
    rootDir,
    'src/main/AGENTS.md',
    [
      '> 继承根 [AGENTS.md](../../AGENTS.md) 全仓约束；本文件仅定义本域专属红线。',
      '- 7 层原生视窗槽位：`below → page → pageSecondary → devtools → shield → splitter → overlay`',
      '',
    ].join('\n'),
  );
  writeFixtureFile(
    rootDir,
    'src/renderer/AGENTS.md',
    [
      '> 继承根 [AGENTS.md](../../AGENTS.md) 全仓约束；本文件仅定义本域专属红线。',
      '- 基础几何使用标准圆弧圆角（Standard Circular Arcs，不使用 superellipse）。',
      '- 皮肤层为 4 套内置双模皮肤（共 8 组色板）× 12 色键（`SKIN_COLOR_KEYS`：`canvas`、`frame`、`sidebar`、`surface`、`text`、`textMuted`、`border`、`accent`、`accentForeground`、`success`、`warning`、`danger`）。',
      '',
    ].join('\n'),
  );
  writeFixtureFile(
    rootDir,
    'bin/AGENTS.md',
    [
      '> 继承根 [AGENTS.md](../AGENTS.md) 全仓约束；本文件仅定义本域专属红线。',
      '- 真源 `bin/commands.mjs`，运行 `npm run check:docs`。',
      '',
    ].join('\n'),
  );
  writeFixtureFile(
    rootDir,
    'plugins/AGENTS.md',
    [
      '> 继承根 [AGENTS.md](../AGENTS.md) 全仓约束；本文件仅定义本域专属红线。',
      '- 清单 `package.json#warren`。',
      '',
    ].join('\n'),
  );
  writeFixtureFile(
    rootDir,
    'tests/AGENTS.md',
    [
      '> 继承根 [AGENTS.md](../AGENTS.md) 全仓约束；本文件仅定义本域专属红线。',
      '- 运行 `npm run test:unit` 与 `npm run test:ui`。',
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
  assert.equal(result.stats.agentsFileCount, LAYERED_AGENTS_SPECS.length);
  assert.ok(result.stats.totalAgentsLines <= 275, `6 份 AGENTS.md 总行数 ${result.stats.totalAgentsLines} 应 <= 275`);
  assert.ok(
    result.stats.agentsBytes <= MAX_AGENTS_BYTES,
    `AGENTS.md 实际 ${result.stats.agentsBytes} bytes，应 <= ${MAX_AGENTS_BYTES}`,
  );
  assert.ok(
    result.stats.handoffLines <= MAX_HANDOFF_LINES,
    `docs/HANDOFF.md 实际 ${result.stats.handoffLines} 行，应 <= ${MAX_HANDOFF_LINES}`,
  );
  assert.equal(result.stats.layerSlotCount, 7);
  assert.equal(result.stats.skinColorKeyCount, 12);
  assert.ok(result.stats.checkedCliFlags >= 10);
  assert.ok(result.stats.rpcMethodCount >= 50);
  assert.ok(result.stats.settingsControlCount >= 30);
  assert.ok(result.stats.checkedLinks >= 20);
  assert.ok(result.stats.checkedNpmScripts >= 5);
  assert.ok(result.stats.checkedPrivacyFiles >= 10);
});

test('负控 1：AGENTS.md 超过字节上限必报错', () => {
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

test('负控 2：AGENTS.md 混入旧 "5 层原生视窗栈" 或 "superellipse(1.5)" / 未否定 superellipse 必报文件与行号', () => {
  withFixture((rootDir) => {
    const base = readFileSync(path.join(rootDir, 'AGENTS.md'), 'utf8');
    const baseLines = base.replace(/\r?\n$/, '').split(/\r?\n/).length;
    writeFixtureFile(
      rootDir,
      'AGENTS.md',
      `${base}- ui/：5 层原生视窗栈\n- chrome 必须带 corner-shape: superellipse(1.5)\n- 卡片圆角用 superellipse\n`,
    );
    const result = validateDocContracts({ rootDir });
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((err) => /5 层原生视窗/.test(err) && err.includes(`AGENTS.md:${baseLines + 1}`)));
    assert.ok(
      result.errors.some((err) => /superellipse\(1\.5\)/.test(err) && err.includes(`AGENTS.md:${baseLines + 2}`)),
    );
    assert.ok(result.errors.some((err) => err.includes(`AGENTS.md:${baseLines + 3}`) && /superellipse/.test(err)));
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

test('负控 6：docs/HANDOFF.md 超过 250 行或历史归档缺失/为空必报错', () => {
  withFixture((rootDir) => {
    writeFixtureFile(rootDir, 'docs/HANDOFF.md', Array.from({ length: 251 }, (_, i) => `line ${i + 1}`).join('\n'));
    writeFixtureFile(rootDir, 'docs/archive/HANDOFF-HISTORY-2026-Q4.md', '   \n');
    const result = validateDocContracts({ rootDir });
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((err) => err.includes('docs/HANDOFF.md:251') && err.includes('250')));
    assert.ok(result.errors.some((err) => err.includes('HANDOFF-HISTORY-2026-Q4.md')));
  });
});

test('负控 7：README.zh-CN.md 塞入不存在的 --nonexistent-flag 必报精确文件与行号', () => {
  withFixture((rootDir) => {
    const readme = readFileSync(path.join(rootDir, 'README.zh-CN.md'), 'utf8');
    writeFixtureFile(
      rootDir,
      'README.zh-CN.md',
      `${readme}\n\`\`\`bash\nwarren env create demo --nonexistent-flag\n\`\`\`\n`,
    );
    const result = validateDocContracts({ rootDir });
    assert.equal(result.ok, false);
    assert.ok(
      result.errors.some((err) => err.includes('README.zh-CN.md:11') && err.includes('--nonexistent-flag')),
      `预期命中 README.zh-CN.md:11 --nonexistent-flag，实际: ${result.errors.join('; ')}`,
    );
  });
});

test('负控 8：核心文档引用幽灵 RPC 方法名必报文件与行号（同时豁免 host.* 与权限名）', () => {
  withFixture((rootDir) => {
    const readme = readFileSync(path.join(rootDir, 'README.md'), 'utf8');
    writeFixtureFile(
      rootDir,
      'README.md',
      `${readme}\n调用 \`warren call env.ghostMethod\` 与 \`browser.fakeOp\`（跳过 \`host.browser.fake\`）。\n`,
    );
    const result = validateDocContracts({ rootDir });
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((err) => err.includes('README.md:8') && err.includes('env.ghostMethod')));
    assert.ok(result.errors.some((err) => err.includes('README.md:8') && err.includes('browser.fakeOp')));
    assert.ok(!result.errors.some((err) => err.includes('host.browser.fake')));
  });
});

test('负控 9：死链 [broken](docs/NO_SUCH_FILE.md) 与回潮过期词汇必报文件与行号', () => {
  withFixture((rootDir) => {
    const readme = readFileSync(path.join(rootDir, 'README.zh-CN.md'), 'utf8');
    writeFixtureFile(
      rootDir,
      'README.zh-CN.md',
      `${readme}\n死链 [broken](docs/NO_SUCH_FILE.md)\n错误：原子批处理\n错误：强制非空域名白名单\n错误：每个环境最多 300 条\n`,
    );
    const result = validateDocContracts({ rootDir });
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((err) => err.includes('README.zh-CN.md:10') && err.includes('docs/NO_SUCH_FILE.md')));
    assert.ok(result.errors.some((err) => err.includes('README.zh-CN.md:11') && err.includes('原子批处理')));
    assert.ok(result.errors.some((err) => err.includes('README.zh-CN.md:12') && err.includes('强制非空域名白名单')));
    assert.ok(result.errors.some((err) => err.includes('README.zh-CN.md:13') && err.includes('300')));
  });
});

test('负控 10：SETTINGS_CONTROL_REGISTRY 重复 id 与未挂载非可选控件必报行号', () => {
  withFixture((rootDir) => {
    writeFixtureFile(
      rootDir,
      'src/renderer/features/settings/settings-registry.ts',
      [
        'export const BUILTIN_SECTION_TITLES = {',
        "  general: '通用与外观',",
        '};',
        'export const SETTINGS_CONTROL_REGISTRY = [',
        '  {',
        "    id: 'general.theme',",
        "    section: 'general',",
        '  },',
        '  {',
        "    id: 'general.theme',",
        "    section: 'general',",
        '  },',
        '  {',
        "    id: 'general.orphan',",
        "    section: 'missing-section',",
        '  },',
        '];',
        '',
      ].join('\n'),
    );
    const result = validateDocContracts({ rootDir });
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((err) => err.includes('settings-registry.ts:10') && err.includes('重复')));
    assert.ok(result.errors.some((err) => err.includes('settings-registry.ts:14') && err.includes('missing-section')));
    assert.ok(result.errors.some((err) => err.includes('settings-registry.ts:14') && err.includes('general.orphan')));
  });
});

test('负控 11：ci.yml 缺少 v* 正式版签名公证硬断言必报错', () => {
  withFixture((rootDir) => {
    writeFixtureFile(
      rootDir,
      '.github/workflows/ci.yml',
      ['jobs:', '  package-macos:', '    steps:', '      - name: Build only', '        run: npm run make', ''].join(
        '\n',
      ),
    );
    const result = validateDocContracts({ rootDir });
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((err) => err.includes('ci.yml') && err.includes('APPLE_ID')));
    assert.ok(result.errors.some((err) => err.includes('ci.yml') && err.includes('APPLE_TEAM_ID')));
    assert.ok(result.errors.some((err) => err.includes('codesign --verify --deep --strict')));
    assert.ok(result.errors.some((err) => err.includes('stapler validate')));
    assert.ok(result.errors.some((err) => err.includes('spctl')));
  });
});

test('负控 12：docs/HANDOFF.md 篡改层槽名或皮肤色键必报文件与行号', () => {
  withFixture((rootDir) => {
    const handoff = readFileSync(path.join(rootDir, 'docs/HANDOFF.md'), 'utf8');
    writeFixtureFile(
      rootDir,
      'docs/HANDOFF.md',
      handoff.replace('pageSecondary', 'pageGhost').replace('`danger`', '`critical`'),
    );
    const result = validateDocContracts({ rootDir });
    assert.equal(result.ok, false);
    assert.ok(
      result.errors.some((err) => err.includes('docs/HANDOFF.md:3') && err.includes('LAYER_SLOTS')),
      `预期命中 HANDOFF.md 层槽名不一致，实际: ${result.errors.join('; ')}`,
    );
    assert.ok(
      result.errors.some((err) => err.includes('docs/HANDOFF.md:4') && err.includes('SKIN_COLOR_KEYS')),
      `预期命中 HANDOFF.md 皮肤色键不一致，实际: ${result.errors.join('; ')}`,
    );
  });
});

test('负控 13：CapabilitySpecs 与 packages/plugin-sdk/index.d.ts 或 plugins/README.md 漂移必报错', () => {
  withFixture((rootDir) => {
    writeFixtureFile(
      rootDir,
      'src/main/plugins/api/demo.ts',
      [
        'export const demoCapabilities = {',
        "  'net.fetch': {",
        "    permission: 'network.fetch',",
        '  },',
        "  'browser.ghost': {",
        "    permission: 'browser.dom.read',",
        '  },',
        '};',
        '',
      ].join('\n'),
    );
    writeFixtureFile(
      rootDir,
      'src/shared/plugin-host-api.ts',
      "export const PLUGIN_HOST_READ_METHODS = ['environment.list', 'browser.info'] as const;\n",
    );
    writeFixtureFile(
      rootDir,
      'packages/plugin-sdk/index.d.ts',
      [
        'export interface PluginHost {',
        '  net: { // 行尾注释兼容',
        '    fetch(url: string): Promise<unknown>;',
        '  };',
        '}',
        'export interface PluginHostApi {',
        '  environment: {',
        '    list(): Promise<unknown>;',
        '  };',
        '}',
        '',
      ].join('\n'),
    );
    // 故意写一个裸单词 ghost 来确认不再被子串误放行（必须带完整 host.<ns>.<method> 或同段命名空间列表）
    writeFixtureFile(rootDir, 'plugins/README.md', '支持 host.net.fetch 与 environment.list（无关词语 ghost）。\n');
    const result = validateDocContracts({ rootDir });
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((err) => err.includes('browser.ghost') && err.includes('index.d.ts')));
    assert.ok(result.errors.some((err) => err.includes('browser.ghost') && err.includes('plugins/README.md')));
    assert.ok(result.errors.some((err) => err.includes('browser.info') && err.includes('PluginHostApi')));
  });
});

test('负控 14：bin/**/*.{mjs,js,cjs} 误引第三方包依赖必报错', () => {
  withFixture((rootDir) => {
    writeFixtureFile(rootDir, 'bin/evil.mjs', "import semver from 'semver';\nconsole.log(semver);\n");
    writeFixtureFile(rootDir, 'bin/evil.js', "import undici from 'undici';\nconsole.log(undici);\n");
    writeFixtureFile(rootDir, 'bin/evil.cjs', "const ajv = require('ajv');\nconsole.log(ajv);\n");
    const result = validateDocContracts({ rootDir });
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((err) => err.includes('bin/evil.mjs') && err.includes('semver')));
    assert.ok(result.errors.some((err) => err.includes('bin/evil.js') && err.includes('undici')));
    assert.ok(result.errors.some((err) => err.includes('bin/evil.cjs') && err.includes('ajv')));
  });
});

test('负控 15：src/renderer 或 src/shared 误引 ajv / undici / chokidar 必报错', () => {
  withFixture((rootDir) => {
    writeFixtureFile(rootDir, 'src/renderer/bad.ts', "import Ajv from 'ajv';\nexport { Ajv };\n");
    writeFixtureFile(rootDir, 'src/shared/bad.ts', "import { fetch } from 'undici';\nexport { fetch };\n");
    const result = validateDocContracts({ rootDir });
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((err) => err.includes('src/renderer/bad.ts') && err.includes('ajv')));
    assert.ok(result.errors.some((err) => err.includes('src/shared/bad.ts') && err.includes('undici')));
  });
});

test('负控 16：缺失子 AGENTS.md 或出现野生 AGENTS.md 必报错', () => {
  withFixture((rootDir) => {
    rmSync(path.join(rootDir, 'bin/AGENTS.md'));
    writeFixtureFile(rootDir, 'src/shared/AGENTS.md', '# wild\n');
    const result = validateDocContracts({ rootDir });
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((err) => err.includes('缺少分层规范文件') && err.includes('bin/AGENTS.md')));
    assert.ok(result.errors.some((err) => err.includes('野生 AGENTS.md') && err.includes('src/shared/AGENTS.md')));
  });
});

test('负控 17：子 AGENTS.md 超行数或字节预算必报错', () => {
  withFixture((rootDir) => {
    const base = readFileSync(path.join(rootDir, 'bin/AGENTS.md'), 'utf8');
    writeFixtureFile(rootDir, 'bin/AGENTS.md', `${base}${Array.from({ length: 40 }, () => 'line').join('\n')}\n`);
    const rendererBase = readFileSync(path.join(rootDir, 'src/renderer/AGENTS.md'), 'utf8');
    writeFixtureFile(rootDir, 'src/renderer/AGENTS.md', `${rendererBase}${'x'.repeat(4_000)}\n`);
    const result = validateDocContracts({ rootDir });
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((err) => err.includes('bin/AGENTS.md') && err.includes('超过上限')));
    assert.ok(result.errors.some((err) => err.includes('src/renderer/AGENTS.md') && err.includes('bytes')));
  });
});

test('负控 18：根漏链子 AGENTS.md、子文件断链或链接越界必报错', () => {
  withFixture((rootDir) => {
    const rootAgents = readFileSync(path.join(rootDir, 'AGENTS.md'), 'utf8');
    writeFixtureFile(rootDir, 'AGENTS.md', rootAgents.replace('- [tests](tests/AGENTS.md)\n', ''));
    const binAgents = readFileSync(path.join(rootDir, 'bin/AGENTS.md'), 'utf8');
    writeFixtureFile(rootDir, 'bin/AGENTS.md', `${binAgents}- [dead](NO_SUCH.md)\n- [escape](../../../outside.md)\n`);
    const result = validateDocContracts({ rootDir });
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((err) => err.includes('AGENTS.md') && err.includes('tests/AGENTS.md')));
    assert.ok(result.errors.some((err) => err.includes('bin/AGENTS.md') && err.includes('NO_SUCH.md')));
    assert.ok(result.errors.some((err) => err.includes('bin/AGENTS.md') && err.includes('越出仓库根目录')));
  });
});

test('负控 19：文档引用不存在的 npm run ghost:cmd 必报文件与行号', () => {
  withFixture((rootDir) => {
    const base = readFileSync(path.join(rootDir, 'AGENTS.md'), 'utf8');
    const baseLines = base.replace(/\r?\n$/, '').split(/\r?\n/).length;
    writeFixtureFile(rootDir, 'AGENTS.md', `${base}- 运行 \`npm run ghost:cmd\`\n`);
    const result = validateDocContracts({ rootDir });
    assert.equal(result.ok, false);
    assert.ok(
      result.errors.some((err) => err.includes(`AGENTS.md:${baseLines + 1}`) && err.includes('npm run ghost:cmd')),
      `预期命中 npm run ghost:cmd 报错，实际: ${result.errors.join('; ')}`,
    );
  });
});

test('负控 20：文档含本机隐私路径、.bb/thread-storage 或 thr_* 必报文件与行号', () => {
  withFixture((rootDir) => {
    const docsReadme = readFileSync(path.join(rootDir, 'docs/README.md'), 'utf8');
    writeFixtureFile(
      rootDir,
      'docs/README.md',
      `${docsReadme}\n路径 /Users/alice/work\n存储 .bb/thread-storage\n线程 thr_abc12345\n`,
    );
    const result = validateDocContracts({ rootDir });
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((err) => err.includes('docs/README.md') && err.includes('/Users/alice')));
    assert.ok(result.errors.some((err) => err.includes('docs/README.md') && err.includes('.bb/thread-storage')));
    assert.ok(result.errors.some((err) => err.includes('docs/README.md') && err.includes('thr_abc12345')));
  });
});

test('负控 21：PRIVACY_SKIP_FILES 为空且拦截相对路径/尖括号链接绕过与全递归隐私向量', () => {
  assert.equal(PRIVACY_SKIP_FILES.size, 0, 'PRIVACY_SKIP_FILES 必须为空（零文件豁免）');
  withFixture((rootDir) => {
    const mainAgents = readFileSync(path.join(rootDir, 'src/main/AGENTS.md'), 'utf8');
    writeFixtureFile(
      rootDir,
      'src/main/AGENTS.md',
      [
        mainAgents.trimEnd(),
        '- 伪造子路径 `ui/ghost.ts` 与相对 `./ghost.ts` 与根越界 `src/../../../package.json`',
        '- 尖括号死链 [dead](<NO_SUCH.md>) 与 [escape](<../../../outside.md>)',
        '',
      ].join('\n'),
    );
    writeFixtureFile(rootDir, 'docs/archive/old.md', '历史残留 THR_ABC12345 与 .bb\\thread-storage\n');
    writeFixtureFile(
      rootDir,
      'plugins/demo/SKILL.md',
      '残留 my_thr_abc12345 与 conversation://12345678-1234-1234-1234-1234567890ab 与 C:\\\\Users\\\\alice\\\\work\n',
    );
    const result = validateDocContracts({ rootDir });
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((err) => err.includes('src/main/AGENTS.md') && err.includes('ui/ghost.ts')));
    assert.ok(result.errors.some((err) => err.includes('src/main/AGENTS.md') && err.includes('./ghost.ts')));
    assert.ok(
      result.errors.some((err) => err.includes('src/main/AGENTS.md') && err.includes('src/../../../package.json')),
    );
    assert.ok(result.errors.some((err) => err.includes('src/main/AGENTS.md') && err.includes('NO_SUCH.md')));
    assert.ok(result.errors.some((err) => err.includes('src/main/AGENTS.md') && err.includes('../../../outside.md')));
    assert.ok(result.errors.some((err) => err.includes('docs/archive/old.md') && err.includes('THR_ABC12345')));
    assert.ok(result.errors.some((err) => err.includes('docs/archive/old.md') && err.includes('.bb\\thread-storage')));
    assert.ok(result.errors.some((err) => err.includes('plugins/demo/SKILL.md') && err.includes('thr_abc12345')));
    assert.ok(
      result.errors.some(
        (err) =>
          err.includes('plugins/demo/SKILL.md') && err.includes('conversation://12345678-1234-1234-1234-1234567890ab'),
      ),
    );
    assert.ok(
      result.errors.some((err) => err.includes('plugins/demo/SKILL.md') && err.includes('C:\\\\Users\\\\alice')),
    );
  });
});

test('负控 22：拦截小写 agents.md、软链 AGENTS.md、子目录 out/AGENTS.md、围栏/注释假链接与扩展文档幽灵 npm script', () => {
  withFixture((rootDir) => {
    writeFixtureFile(rootDir, 'src/shared/agents.md', '# lower\n');
    writeFixtureFile(rootDir, 'src/out/AGENTS.md', '# nested out\n');
    mkdirSync(path.join(rootDir, 'src/shared/link-dir'), { recursive: true });
    symlinkSync(path.join(rootDir, 'bin/AGENTS.md'), path.join(rootDir, 'src/shared/link-dir/AGENTS.md'));
    const rootAgents = readFileSync(path.join(rootDir, 'AGENTS.md'), 'utf8');
    writeFixtureFile(
      rootDir,
      'AGENTS.md',
      rootAgents
        .replace('- [main](src/main/AGENTS.md)', '~~~\n- [main](src/main/AGENTS.md)\n~~~')
        .replace('- [bin](bin/AGENTS.md)', '<!-- - [bin](bin/AGENTS.md) -->'),
    );
    const readme = readFileSync(path.join(rootDir, 'README.md'), 'utf8');
    writeFixtureFile(rootDir, 'README.md', `${readme}\nRun \`npm run ghost:script\`\n`);
    const result = validateDocContracts({ rootDir });
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((err) => err.includes('src/shared/agents.md')));
    assert.ok(result.errors.some((err) => err.includes('src/out/AGENTS.md')));
    assert.ok(
      result.errors.some((err) => err.includes('软链 AGENTS.md') && err.includes('src/shared/link-dir/AGENTS.md')),
    );
    assert.ok(result.errors.some((err) => err.includes('缺少指向子规范文件') && err.includes('src/main/AGENTS.md')));
    assert.ok(result.errors.some((err) => err.includes('缺少指向子规范文件') && err.includes('bin/AGENTS.md')));
    assert.ok(result.errors.some((err) => err.includes('README.md') && err.includes('npm run ghost:script')));
  });
});
