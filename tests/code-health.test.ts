import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const SCRIPT = path.resolve(import.meta.dirname, '..', 'scripts', 'check-code-health.mjs');

function makeTempRepo() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'warren-code-health-test-'));
  mkdirSync(path.join(dir, 'src', 'shared'), { recursive: true });
  mkdirSync(path.join(dir, 'bin'), { recursive: true });
  mkdirSync(path.join(dir, 'scripts'), { recursive: true });
  writeFileSync(
    path.join(dir, 'src', 'shared', 'expected-error.ts'),
    `export function ignoreExpectedCleanupError(_err: unknown, _reason: string): boolean { return true; }\n`,
    'utf8',
  );
  writeFileSync(
    path.join(dir, 'bin', 'expected-error.mjs'),
    `export function ignoreExpectedCleanupError(_err, _reason) { return true; }\n`,
    'utf8',
  );
  return dir;
}

function runHealth(root: string, extraArgs: string[] = []): { status: number; output: string } {
  try {
    const out = execFileSync(process.execPath, [SCRIPT, `--root=${root}`, '--skip-type-aware', ...extraArgs], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { status: 0, output: out };
  } catch (err) {
    const stdout = err && typeof err === 'object' && 'stdout' in err ? String(err.stdout ?? '') : '';
    const stderr = err && typeof err === 'object' && 'stderr' in err ? String(err.stderr ?? '') : '';
    return {
      status: err && typeof err === 'object' && 'status' in err ? Number(err.status) : 1,
      output: stdout + stderr,
    };
  }
}

function initBaseline(root: string): void {
  const res = runHealth(root, ['--write-baseline']);
  assert.equal(res.status, 0, res.output);
}

function initGitRepo(dir: string): void {
  execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'base'], { cwd: dir, stdio: 'ignore' });
}

test('正例：合规代码与同域合法命名/命名空间 ignoreExpectedCleanupError 通过门禁', () => {
  const dir = makeTempRepo();
  try {
    writeFileSync(
      path.join(dir, 'src', 'ok.ts'),
      `import { ignoreExpectedCleanupError } from './shared/expected-error.ts';
import * as ee from './shared/expected-error.ts';
export function clean(fn: () => void): void {
  try { fn(); } catch (err) { ignoreExpectedCleanupError(err, 'already-closed'); }
  try { fn(); } catch (err) { ee.ignoreExpectedCleanupError(err, 'already-destroyed'); }
}
`,
      'utf8',
    );
    initBaseline(dir);
    const res = runHealth(dir);
    assert.equal(res.status, 0, res.output);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('负控：新增 >1000 行文件与 .mts 空 catch 均被拦截', () => {
  const dir = makeTempRepo();
  try {
    initBaseline(dir);
    const lines = Array.from({ length: 1002 }, (_, i) => `export const v${i} = ${i};`).join('\n');
    writeFileSync(path.join(dir, 'src', 'huge.ts'), lines, 'utf8');
    writeFileSync(
      path.join(dir, 'src', 'swallow.mts'),
      `export function f() { try { g(); } catch {} } function g() {}\n`,
      'utf8',
    );
    const res = runHealth(dir);
    assert.notEqual(res.status, 0);
    assert.match(res.output, /\[large-file\].*huge\.ts/);
    assert.match(res.output, /\[silent-catch\] src\/swallow\.mts 静默吞错新增: 1 > 0/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('负控：新增 CC>35 函数与高复杂度匿名回调均被拦截', () => {
  const dir = makeTempRepo();
  try {
    initBaseline(dir);
    const branches = Array.from({ length: 36 }, (_, i) => `if (x === ${i}) return ${i};`).join('\n');
    writeFileSync(
      path.join(dir, 'src', 'complex.ts'),
      `export function run(items: number[]) {
  return items.map((x) => {
    ${branches}
    return -1;
  });
}
`,
      'utf8',
    );
    const res = runHealth(dir);
    assert.notEqual(res.status, 0);
    assert.match(res.output, /\[high-cc\].*<anon:run>/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('负控：新增空 catch、空 .catch(() => {}) 与 .then(undefined, () => {}) 被拦截', () => {
  const dir = makeTempRepo();
  try {
    initBaseline(dir);
    writeFileSync(
      path.join(dir, 'src', 'swallow.ts'),
      `export async function bad(p: Promise<void>) {
  try { await p; } catch {}
  await p.catch(() => {});
  await p.then(undefined, () => {});
}
`,
      'utf8',
    );
    const res = runHealth(dir);
    assert.notEqual(res.status, 0);
    assert.match(res.output, /\[silent-catch\] src\/swallow\.ts 静默吞错新增: 3 > 0/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('负控：AST 反作弊拦截全部伪处理、块级/export noop 与 ignore 注释', () => {
  const cases: ReadonlyArray<readonly [string, string, RegExp]> = [
    ['void e', `export function f() { try { g(); } catch (e) { void e; } } function g() {}`, /void-catch-param/],
    ['bare e', `export function f() { try { g(); } catch (e) { e; } } function g() {}`, /bare-catch-param/],
    [
      'String(e)',
      `export function f() { try { g(); } catch (e) { String(e); } } function g() {}`,
      /coerce-catch-param/,
    ],
    [
      'const _ = e',
      `export function f() { try { g(); } catch (e) { const _ = e; } } function g() {}`,
      /alias-catch-param/,
    ],
    [
      'export noop',
      `export const noop = () => {}; export function f(p: Promise<void>) { p.catch(noop); }`,
      /local-noop-catch/,
    ],
    ['block noop', `export function f(p: Promise<void>) { const noop = () => {}; p.catch(noop); }`, /local-noop-catch/],
    ['ignore comment', `export function f() { try { g(); } catch { /* ignore */ } } function g() {}`, /ignore-comment/],
    [
      'multi-stmt unused alias catch',
      `export function f() { try { g(); } catch (e) { const _x = e; return null; } } function g() {}`,
      /silent-catch/,
    ],
  ];
  for (const [label, code, pattern] of cases) {
    const dir = makeTempRepo();
    try {
      initBaseline(dir);
      writeFileSync(path.join(dir, 'src', 'cheat.ts'), code, 'utf8');
      const res = runHealth(dir);
      assert.notEqual(res.status, 0, `${label} 必须被拦截`);
      assert.match(res.output, pattern, `${label} 输出应匹配 ${pattern}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('负控：跨域导入、命名空间非法 reason、动态 import 与 re-export expected-error 被拦截', () => {
  const dir = makeTempRepo();
  try {
    initBaseline(dir);
    writeFileSync(
      path.join(dir, 'src', 'cross.ts'),
      `import { ignoreExpectedCleanupError } from '../bin/expected-error.mjs';
export function f() {
  try { throw new Error('x'); } catch (e) { ignoreExpectedCleanupError(e, 'enoent'); }
}
`,
      'utf8',
    );
    writeFileSync(
      path.join(dir, 'src', 'bad-ns.ts'),
      `import * as ee from './shared/expected-error.ts';
export function f() {
  try { throw new Error('x'); } catch (e) { ee.ignoreExpectedCleanupError(e, 'made-up-reason'); }
}
`,
      'utf8',
    );
    writeFileSync(
      path.join(dir, 'src', 'dyn.ts'),
      `export const load = () => import('./shared/expected-error.ts');
export { ignoreExpectedCleanupError } from './shared/expected-error.ts';
`,
      'utf8',
    );
    const res = runHealth(dir);
    assert.notEqual(res.status, 0);
    assert.match(res.output, /cross-domain-expected-error/);
    assert.match(res.output, /invalid-reason/);
    assert.match(res.output, /dynamic-expected-error/);
    assert.match(res.output, /reexport-expected-error/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('守恒预算：将裸 silentCatch 1:1 转化为合法 ignoreExpectedCleanupError 不触发自锁', () => {
  const dir = makeTempRepo();
  try {
    writeFileSync(
      path.join(dir, 'src', 'legacy.ts'),
      `export function f() { try { g(); } catch {} } function g() {}\n`,
      'utf8',
    );
    initBaseline(dir);
    writeFileSync(
      path.join(dir, 'src', 'legacy.ts'),
      `import { ignoreExpectedCleanupError } from './shared/expected-error.ts';
export function f() { try { g(); } catch (err) { ignoreExpectedCleanupError(err, 'enoent'); } } function g() {}
`,
      'utf8',
    );
    const res = runHealth(dir);
    assert.equal(res.status, 0, res.output);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('负控：--verify-ratchet 拦截不存在的 baseRef、抬高基线、Object.freeze 动态常量篡改', () => {
  const dir = makeTempRepo();
  try {
    const checkerRaw = readFileSync(SCRIPT, 'utf8');
    mkdirSync(path.join(dir, 'scripts', 'lib'), { recursive: true });
    writeFileSync(path.join(dir, 'scripts', 'check-code-health.mjs'), checkerRaw, 'utf8');
    initBaseline(dir);
    const baselinePath = path.join(dir, 'scripts', 'code-health-baseline.json');
    initGitRepo(dir);

    const badRef = runHealth(dir, ['--verify-ratchet', '--base=nonexistent-ref']);
    assert.notEqual(badRef.status, 0);
    assert.match(badRef.output, /\[ratchet-invalid-base\]/);

    const baseline = JSON.parse(readFileSync(baselinePath, 'utf8'));
    baseline.escapes.asNever = 99;
    baseline.maxTotalErrorIgnores = 999;
    baseline.largeFiles['src/tampered.ts'] = 1500;
    writeFileSync(baselinePath, JSON.stringify(baseline, null, 2) + '\n', 'utf8');

    const tamperedScript = checkerRaw.replace(
      "const SCAN_DIRS = ['src', 'bin', 'plugins', 'packages'];",
      "const SCAN_DIRS = Object.freeze(['src']);",
    );
    writeFileSync(path.join(dir, 'scripts', 'check-code-health.mjs'), tamperedScript, 'utf8');

    const res = runHealth(dir, ['--verify-ratchet', '--base=HEAD']);
    assert.notEqual(res.status, 0);
    assert.match(res.output, /\[ratchet-tamper\] escapes 上调了上限 asNever/);
    assert.match(res.output, /\[ratchet-tamper\] maxTotalErrorIgnores 被抬高或移除/);
    assert.match(res.output, /\[ratchet-tamper\] largeFiles 新增了基线条目: src\/tampered\.ts/);
    assert.match(res.output, /\[ratchet-tamper\] .*受控常量 SCAN_DIRS 无法静态提取/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

void test('SLOC 度量：追加 500 行 JSDoc 注释不增加 SLOC，追加有效代码超 1,000 SLOC 必须报红', () => {
  const dir = makeTempRepo();
  try {
    initBaseline(dir);
    // 800 行有效代码（含行尾注释）+ 500 行纯 JSDoc 注释 => 物理 1300+ 行，但 SLOC 仅 800 <= 1000
    const jsdoc = [
      '/**',
      ...Array.from({ length: 498 }, (_, i) => ` * 防坑注释第 ${i + 1} 行：说明为何不能删减校验`),
      ' */',
    ].join('\n');
    const code800 = Array.from({ length: 800 }, (_, i) => `export const c${i} = ${i}; // 行尾注释计为 1 SLOC`).join(
      '\n',
    );
    writeFileSync(path.join(dir, 'src', 'commented.ts'), `${jsdoc}\n${code800}\n`, 'utf8');
    const okRes = runHealth(dir);
    assert.equal(okRes.status, 0, `800 SLOC + 500 行注释必须通过门禁: ${okRes.output}`);

    // 1001 行纯有效代码 => 必须触发 [large-file] 报红
    const code1001 = Array.from({ length: 1001 }, (_, i) => `export const x${i} = ${i};`).join('\n');
    writeFileSync(path.join(dir, 'src', 'over-sloc.ts'), `${code1001}\n`, 'utf8');
    const badRes = runHealth(dir);
    assert.notEqual(badRes.status, 0);
    assert.match(badRes.output, /\[large-file\].*over-sloc\.ts \(1001L\)/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

void test('负控：AST 反作弊拦截 ignoreExpectedCleanupError 伪造 noop onUnexpected 回调', () => {
  const cases: ReadonlyArray<readonly [string, string]> = [
    ['empty arrow', `{ onUnexpected: () => {} }`],
    ['literal return arrow', `{ onUnexpected: () => null }`],
    ['empty method', `{ onUnexpected() {} }`],
    ['alias method', `{ onUnexpected(e) { const _ = e; } }`],
    ['void param arrow', `{ onUnexpected: (e) => { void e; } }`],
    ['local noop ref', `{ onUnexpected: noop }`],
  ];
  for (const [label, optsExpr] of cases) {
    const dir = makeTempRepo();
    try {
      initBaseline(dir);
      writeFileSync(
        path.join(dir, 'src', 'fake-cb.ts'),
        `import { ignoreExpectedCleanupError } from './shared/expected-error.ts';
const noop = () => {};
export function f() {
  try { g(); } catch (err) { ignoreExpectedCleanupError(err, 'enoent', ${optsExpr}); }
}
function g() {}
`,
        'utf8',
      );
      const res = runHealth(dir);
      assert.notEqual(res.status, 0, `${label} 必须被拦截`);
      assert.match(res.output, /\[anti-cheat:noop-on-unexpected\]/, `${label} 应触发 noop-on-unexpected`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

void test('负控：catch 外部包装函数调用 ignoreExpectedCleanupError 仍校验 reason 与 onUnexpected', () => {
  const dir = makeTempRepo();
  try {
    initBaseline(dir);
    writeFileSync(
      path.join(dir, 'src', 'wrap.ts'),
      `import { ignoreExpectedCleanupError } from './shared/expected-error.ts';
export function wrap(err: unknown) {
  return ignoreExpectedCleanupError(err, 'bad-reason', { onUnexpected: () => {} });
}
`,
      'utf8',
    );
    const res = runHealth(dir);
    assert.notEqual(res.status, 0);
    assert.match(res.output, /\[anti-cheat:invalid-reason\]/);
    assert.match(res.output, /\[anti-cheat:noop-on-unexpected\]/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

void test('负控：--verify-ratchet 拦截抬高 ERROR_IGNORE_BUDGET_BUFFER 受控常量', () => {
  const dir = makeTempRepo();
  try {
    const checkerRaw = readFileSync(SCRIPT, 'utf8');
    mkdirSync(path.join(dir, 'scripts', 'lib'), { recursive: true });
    writeFileSync(path.join(dir, 'scripts', 'check-code-health.mjs'), checkerRaw, 'utf8');
    initBaseline(dir);
    initGitRepo(dir);

    const tamperedScript = checkerRaw.replace(
      'const ERROR_IGNORE_BUDGET_BUFFER = 15;',
      'const ERROR_IGNORE_BUDGET_BUFFER = 99;',
    );
    writeFileSync(path.join(dir, 'scripts', 'check-code-health.mjs'), tamperedScript, 'utf8');
    const res = runHealth(dir, ['--verify-ratchet', '--base=HEAD']);
    assert.notEqual(res.status, 0);
    assert.match(res.output, /\[ratchet-tamper\] ERROR_IGNORE_BUDGET_BUFFER 常量被抬高: 15 -> 99/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
