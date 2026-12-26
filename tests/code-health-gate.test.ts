import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const SCRIPT = path.resolve(import.meta.dirname, '..', 'scripts', 'check-code-health.mjs');

function makeTempRepo(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'warren-ch-gate-'));
  mkdirSync(path.join(dir, 'src', 'renderer', 'lib'), { recursive: true });
  mkdirSync(path.join(dir, 'scripts'), { recursive: true });
  writeFileSync(
    path.join(dir, 'scripts', 'code-health-baseline.json'),
    JSON.stringify({
      version: 1,
      maxFileLines: 1000,
      maxComplexity: 35,
      maxTotalErrorIgnores: 0,
      largeFiles: {},
      highComplexityFns: {},
      silentCatches: {},
      expectedCleanupByReason: {},
      escapes: { asAny: 0, colonAny: 0, tsIgnore: 0, tsExpectError: 0, asNever: 0, lintDisable: 0 },
      tsExpectErrorAllowlist: [],
      typeAwareRatchet: {},
    }),
    'utf8',
  );
  return dir;
}

function readProcOutput(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Buffer.isBuffer(value)) return value.toString('utf8');
  return '';
}

function runHealth(root: string): { status: number; output: string } {
  try {
    const out = execFileSync(process.execPath, [SCRIPT, `--root=${root}`, '--skip-type-aware'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { status: 0, output: out };
  } catch (err) {
    const stdout = err && typeof err === 'object' && 'stdout' in err ? readProcOutput(err.stdout) : '';
    const stderr = err && typeof err === 'object' && 'stderr' in err ? readProcOutput(err.stderr) : '';
    return {
      status: err && typeof err === 'object' && 'status' in err ? Number(err.status) : 1,
      output: stdout + stderr,
    };
  }
}

void test('AST 加固负控：拦截空语句、void 0、无诊断常量对象与两语句无副作用吞错', () => {
  const dir = makeTempRepo();
  try {
    writeFileSync(
      path.join(dir, 'src', 'silent.ts'),
      `export async function demo(p: Promise<void>) {
  try { await p; } catch { ; }
  try { await p; } catch { void 0; }
  try { await p; } catch { return { ok: false }; }
  try { await p; } catch { const _x = 0; return null; }
  await p.catch(() => { const _y = 0; return undefined; });
  await p.catch(() => { return { ok: false }; });
  await p.catch(() => ({ ok: false }));
}
`,
      'utf8',
    );
    const res = runHealth(dir);
    assert.notEqual(res.status, 0);
    assert.match(res.output, /\[silent-catch\] src\/silent\.ts 静默吞错新增: 7 > 0/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

void test('AST 加固豁免：含非空诊断字段 error / message / reason 的对象返回零误杀', () => {
  const dir = makeTempRepo();
  try {
    writeFileSync(
      path.join(dir, 'src', 'diag.ts'),
      `export function parseJson() {
  try { return { ok: true, value: JSON.parse('{}') }; } catch { return { ok: false, error: '非法 JSON' }; }
}
export function load() {
  try { return { ok: true }; } catch { return { ok: false, message: '加载失败' }; }
}
export function check() {
  try { return { ok: true }; } catch { return { ok: false, reason: 'invalid-format' }; }
}
export function emptyErr() {
  try { return { ok: true }; } catch { return { ok: false, error: '' }; }
}
`,
      'utf8',
    );
    const res = runHealth(dir);
    assert.notEqual(res.status, 0);
    // 仅 emptyErr（error 为空串）被判定为 silentCatch，其余 3 个带诊断文案的函数必须豁免
    assert.match(res.output, /\[silent-catch\] src\/diag\.ts 静默吞错新增: 1 > 0/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

void test('AST 加固负控：拦截非常量与模板动态 import()，仅放行静态字面量与窄白名单文件', () => {
  const dir = makeTempRepo();
  try {
    writeFileSync(
      path.join(dir, 'src', 'renderer', 'lib', 'plugin-runtime.ts'),
      `export async function loadPlugin(url: string) {
  return import(url);
}
`,
      'utf8',
    );
    writeFileSync(
      path.join(dir, 'src', 'static-ok.ts'),
      `export async function loadStatic() {
  return import('./diag.ts');
}
`,
      'utf8',
    );
    const okRes = runHealth(dir);
    assert.equal(okRes.status, 0, okRes.output);

    writeFileSync(
      path.join(dir, 'src', 'bad-dyn.ts'),
      `export async function bypass() {
  const mod = './expected-' + 'error.ts';
  await import(mod);
  await import(\`./expected-error.ts\`);
  await import('./a' + '.ts');
}
`,
      'utf8',
    );
    const badRes = runHealth(dir);
    assert.notEqual(badRes.status, 0);
    const matches = badRes.output.match(/\[anti-cheat:dynamic-import\]/g) ?? [];
    assert.equal(matches.length, 3, badRes.output);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
