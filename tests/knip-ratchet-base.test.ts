import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const SCRIPT = path.join(REPO_ROOT, 'scripts', 'check-knip.mjs');

const VALID_CHECK_KNIP = [
  "const prodReport = runKnipJson(['--production']);",
  'const prodFiles = collectReportFiles(prodReport);',
  'const allFiles = [...new Set([...regularFiles, ...prodFiles])];',
  "const hardChecks = [['files', allFiles], ['dependencies', collectItems('dependencies')], ['devDependencies', collectItems('devDependencies')], ['unlisted', collectItems('unlisted')], ['unresolved', collectItems('unresolved')], ['binaries', collectItems('binaries')]];",
  'const failures = [];',
  'for (const [label, items] of hardChecks) { if (items.length > 0) { failures.push(label); } }',
].join('\n');

function initRepoWithRemoteMain(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'warren-knip-base-'));
  mkdirSync(path.join(dir, 'scripts'), { recursive: true });
  writeFileSync(path.join(dir, 'knip.json'), JSON.stringify({ entry: ['src/index.ts!'], project: ['src/**/*.ts!'] }));
  writeFileSync(path.join(dir, 'scripts', 'knip-baseline.json'), JSON.stringify({ exports: 10, types: 5 }));
  writeFileSync(path.join(dir, 'scripts', 'check-knip.mjs'), VALID_CHECK_KNIP);

  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['add', '-A'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'base'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['update-ref', 'refs/remotes/origin/main', 'HEAD'], { cwd: dir, stdio: 'ignore' });

  // PR 分支连续两次提交，第一次抬高上限，第二次保持不动；若错误回退 HEAD~1 则会漏检
  execFileSync('git', ['checkout', '-b', 'feat/pr-check'], { cwd: dir, stdio: 'ignore' });
  writeFileSync(path.join(dir, 'scripts', 'knip-baseline.json'), JSON.stringify({ exports: 25, types: 5 }));
  execFileSync('git', ['add', 'scripts/knip-baseline.json'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'raise cap'], { cwd: dir, stdio: 'ignore' });

  writeFileSync(path.join(dir, 'README.md'), 'noop\n');
  execFileSync('git', ['add', 'README.md'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'docs only'], { cwd: dir, stdio: 'ignore' });
  return dir;
}

void test('check-knip --verify-ratchet：优先使用 origin/$GITHUB_BASE_REF，显式 --base 最高优先级，缺失/空白回退 HEAD~1', () => {
  const dir = initRepoWithRemoteMain();
  try {
    const cleanEnv = { ...process.env };
    delete cleanEnv.GITHUB_BASE_REF;

    // 1) 未设 GITHUB_BASE_REF 时回退 HEAD~1（docs only 提交相对 raise cap 未变）
    const fallbackRes = spawnSync(process.execPath, [SCRIPT, '--verify-ratchet', '--cwd', dir], {
      cwd: REPO_ROOT,
      env: cleanEnv,
      encoding: 'utf8',
    });
    assert.equal(fallbackRes.status, 0, fallbackRes.stderr);
    assert.match(fallbackRes.stdout, /base=HEAD~1/);

    // 2) 设置 GITHUB_BASE_REF=main 时必须对齐 origin/main 并抓出历史提交抬高棘轮
    const prRes = spawnSync(process.execPath, [SCRIPT, '--verify-ratchet', '--cwd', dir], {
      cwd: REPO_ROOT,
      env: { ...cleanEnv, GITHUB_BASE_REF: 'main' },
      encoding: 'utf8',
    });
    assert.notEqual(prRes.status, 0);
    assert.match(prRes.stderr, /上调了上限 exports: 10 -> 25/);

    // 3) 显式 --base=HEAD 覆盖 GITHUB_BASE_REF
    const explicitRes = spawnSync(process.execPath, [SCRIPT, '--verify-ratchet', '--base=HEAD', '--cwd', dir], {
      cwd: REPO_ROOT,
      env: { ...cleanEnv, GITHUB_BASE_REF: 'main' },
      encoding: 'utf8',
    });
    assert.equal(explicitRes.status, 0, explicitRes.stderr);
    assert.match(explicitRes.stdout, /base=HEAD/);

    // 4) 空白或不存在的 GITHUB_BASE_REF 安全回退 HEAD~1
    for (const badRef of ['   ', 'does-not-exist-branch']) {
      const res = spawnSync(process.execPath, [SCRIPT, '--verify-ratchet', '--cwd', dir], {
        cwd: REPO_ROOT,
        env: { ...cleanEnv, GITHUB_BASE_REF: badRef },
        encoding: 'utf8',
      });
      assert.equal(res.status, 0, res.stderr);
      assert.match(res.stdout, /base=HEAD~1/);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
