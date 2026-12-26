import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');

interface PathRule {
  match: RegExp;
  unit?: string[];
  ui?: string[];
}

function loadPathRules(): { rules: PathRule[]; allUnitTests: string[]; allUiTests: string[] } {
  const tcSrc = readFileSync(path.join(REPO_ROOT, 'scripts', 'test-changed.mjs'), 'utf8');
  const allUnitTests = readdirSync(path.join(REPO_ROOT, 'tests'))
    .filter((n) => n.endsWith('.test.ts'))
    .sort()
    .map((n) => `tests/${n}`);
  const allUiTests = readdirSync(path.join(REPO_ROOT, 'tests', 'ui'))
    .filter((n) => n.endsWith('.test.tsx'))
    .sort()
    .map((n) => `tests/ui/${n}`);
  const match = tcSrc.match(/const PATH_RULES = (\[[\s\S]*?\n\]);/);
  assert.ok(match, 'scripts/test-changed.mjs 必须保留标准 const PATH_RULES = [...] 数组');
  const rules = vm.runInNewContext(`(${match[1]})`, { allUnitTests, allUiTests }) as PathRule[];
  return { rules, allUnitTests, allUiTests };
}

function routeFile(file: string, rules: PathRule[], allUnitTests: string[], allUiTests: string[]) {
  const unit = new Set<string>();
  const ui = new Set<string>();
  for (const r of rules) {
    if (r.match.test(file)) {
      for (const t of r.unit ?? []) if (allUnitTests.includes(t)) unit.add(t);
      for (const t of r.ui ?? []) if (allUiTests.includes(t)) ui.add(t);
    }
  }
  return { unit: [...unit], ui: [...ui] };
}

void test('test-changed.mjs：高危文件零漏配且关键测试路由全部命中真实文件', () => {
  const { rules, allUnitTests, allUiTests } = loadPathRules();

  for (const file of [
    'src/main/app-protocol.ts',
    '.dependency-cruiser.cjs',
    '.github/workflows/ci.yml',
    'plugins/example-cookies/server.js',
    'tsconfig.json',
    'forge.config.cjs',
    'scripts/lib/notarize-dmg.cjs',
    'scripts/lib/prune-bundle.cjs',
    'scripts/check-code-health.mjs',
    'scripts/check-knip.mjs',
    'scripts/test-changed.mjs',
    'vite.main.config.mjs',
    'vite.preload.config.mjs',
    'tests/e2e/e2e-harness.mjs',
  ]) {
    const routed = routeFile(file, rules, allUnitTests, allUiTests);
    assert.ok(routed.unit.length + routed.ui.length > 0, `${file} 不得路由到 0 个测试`);
  }

  const browserRouted = routeFile('src/main/browser/snapshot-dom-augment.ts', rules, allUnitTests, allUiTests);
  assert.ok(browserRouted.unit.includes('tests/benchmark-fixes.test.ts'));
  assert.ok(browserRouted.unit.includes('tests/snapshot-dom-augment.test.ts'));
  assert.ok(browserRouted.unit.includes('tests/browser-locator-frames.test.ts'));

  const acctRouted = routeFile('plugins/account-manager/src/fill-runner.js', rules, allUnitTests, allUiTests);
  assert.ok(acctRouted.unit.includes('tests/w5-official-plugins-offline.test.ts'));

  const binRouted = routeFile('bin/commands.mjs', rules, allUnitTests, allUiTests);
  assert.ok(binRouted.unit.includes('tests/doc-contracts.test.ts'));
  assert.ok(binRouted.unit.includes('tests/cli-commands-fixes.test.ts'));

  for (const r of rules) {
    for (const t of [...(r.unit ?? []), ...(r.ui ?? [])]) {
      assert.ok(existsSync(path.join(REPO_ROOT, t)), `PATH_RULES 引用的测试文件不存在: ${t}`);
    }
  }
});
