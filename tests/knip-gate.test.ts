import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const SCRIPT = path.join(REPO_ROOT, 'scripts', 'check-knip.mjs');

function initGitFixture(files: Record<string, string>): string {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'warren-knip-ratchet-'));
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(tmpDir, rel);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
  execFileSync('git', ['init', '-b', 'main'], { cwd: tmpDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: tmpDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: tmpDir, stdio: 'ignore' });
  execFileSync('git', ['add', '-A'], { cwd: tmpDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'base'], { cwd: tmpDir, stdio: 'ignore' });
  return tmpDir;
}

test('check-knip：当前仓库满足死文件/依赖/二进制全 0 且未超导出棘轮', () => {
  const out = execFileSync(process.execPath, [SCRIPT], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  });
  assert.match(out, /files=0 deps=0 devDeps=0 unlisted=0 unresolved=0 binaries=0/);
});

test('check-knip：隔离夹具新增孤儿死文件时必须报红退出', () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'warren-knip-gate-'));
  try {
    mkdirSync(path.join(tmpDir, 'src'), { recursive: true });
    mkdirSync(path.join(tmpDir, 'scripts'), { recursive: true });
    writeFileSync(path.join(tmpDir, 'package.json'), JSON.stringify({ name: 'fixture', type: 'module' }));
    writeFileSync(
      path.join(tmpDir, 'knip.json'),
      JSON.stringify({
        entry: ['src/index.ts!'],
        project: ['src/**/*.ts'],
      }),
    );
    writeFileSync(path.join(tmpDir, 'scripts', 'knip-baseline.json'), JSON.stringify({ exports: 0, types: 0 }));
    writeFileSync(path.join(tmpDir, 'src', 'index.ts'), 'console.log("ok");\n');

    const okRes = spawnSync(process.execPath, [SCRIPT, '--cwd', tmpDir], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    });
    assert.equal(okRes.status, 0, okRes.stderr);

    writeFileSync(path.join(tmpDir, 'src', 'orphan.ts'), 'export const dead = 1;\n');
    const badRes = spawnSync(process.execPath, [SCRIPT, '--cwd', tmpDir], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    });
    assert.notEqual(badRes.status, 0, '新增孤儿死文件必须失败');
    assert.match(badRes.stderr, /files=1/);
    assert.match(badRes.stderr, /orphan\.ts/);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('check-knip --verify-ratchet：篡改抬高基线、扩大 ignore、缩小 project、降级 rules 或删硬门必须报红', () => {
  const scriptContent = [
    "const hardChecks = [['files', []], ['dependencies', []], ['devDependencies', []], ['unlisted', []], ['unresolved', []], ['binaries', []]];",
    'if (items.length > 0) process.exit(1);',
  ].join('\n');
  const baseConfig = {
    entry: ['src/index.ts!'],
    project: ['src/**/*.ts'],
    ignore: ['fixtures/**'],
    ignoreDependencies: ['shadcn'],
    ignoreBinaries: ['diff'],
  };
  const tmpDir = initGitFixture({
    'knip.json': JSON.stringify(baseConfig, null, 2),
    'scripts/knip-baseline.json': JSON.stringify({ exports: 225, types: 91 }, null, 2),
    'scripts/check-knip.mjs': scriptContent,
  });

  try {
    // 未篡改应通过
    const okRes = spawnSync(process.execPath, [SCRIPT, '--verify-ratchet', '--base=HEAD', '--cwd', tmpDir], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    });
    assert.equal(okRes.status, 0, okRes.stderr);

    // ① 抬高 exports 上限
    writeFileSync(
      path.join(tmpDir, 'scripts/knip-baseline.json'),
      JSON.stringify({ exports: 300, types: 91 }, null, 2),
    );
    const raiseRes = spawnSync(process.execPath, [SCRIPT, '--verify-ratchet', '--base=HEAD', '--cwd', tmpDir], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    });
    assert.notEqual(raiseRes.status, 0);
    assert.match(raiseRes.stderr, /上调了上限 exports: 225 -> 300/);
    writeFileSync(
      path.join(tmpDir, 'scripts/knip-baseline.json'),
      JSON.stringify({ exports: 225, types: 91 }, null, 2),
    );

    // ② 向 knip.json#ignore 塞新路径
    writeFileSync(
      path.join(tmpDir, 'knip.json'),
      JSON.stringify({ ...baseConfig, ignore: ['fixtures/**', 'src/legacy/**'] }, null, 2),
    );
    const ignoreRes = spawnSync(process.execPath, [SCRIPT, '--verify-ratchet', '--base=HEAD', '--cwd', tmpDir], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    });
    assert.notEqual(ignoreRes.status, 0);
    assert.match(ignoreRes.stderr, /ignore.*src\/legacy\/\*\*/);

    // ③ 缩小 project + 新增降级 rules
    writeFileSync(
      path.join(tmpDir, 'knip.json'),
      JSON.stringify({ ...baseConfig, project: [], rules: { files: 'warn' } }, null, 2),
    );
    const ruleRes = spawnSync(process.execPath, [SCRIPT, '--verify-ratchet', '--base=HEAD', '--cwd', tmpDir], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    });
    assert.notEqual(ruleRes.status, 0);
    assert.match(ruleRes.stderr, /project 移除了覆盖范围/);
    assert.match(ruleRes.stderr, /rules\.files 新增降级配置/);
    writeFileSync(path.join(tmpDir, 'knip.json'), JSON.stringify(baseConfig, null, 2));

    // ④ 删除强制清零项
    writeFileSync(path.join(tmpDir, 'scripts/check-knip.mjs'), 'if (items.length > 0) process.exit(1);\n');
    const stripRes = spawnSync(process.execPath, [SCRIPT, '--verify-ratchet', '--base=HEAD', '--cwd', tmpDir], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    });
    assert.notEqual(stripRes.status, 0);
    assert.match(stripRes.stderr, /缺失强制清零项: files/);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
