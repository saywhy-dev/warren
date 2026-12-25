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

test('check-knip：隔离夹具新增孤儿死文件或仅被测试养活的死生产文件均必须报红退出', () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'warren-knip-gate-'));
  try {
    mkdirSync(path.join(tmpDir, 'src'), { recursive: true });
    mkdirSync(path.join(tmpDir, 'tests'), { recursive: true });
    mkdirSync(path.join(tmpDir, 'scripts'), { recursive: true });
    writeFileSync(path.join(tmpDir, 'package.json'), JSON.stringify({ name: 'fixture', type: 'module' }));
    writeFileSync(
      path.join(tmpDir, 'knip.json'),
      JSON.stringify({
        entry: ['src/index.ts!', 'tests/*.test.ts'],
        project: ['src/**/*.ts!', 'tests/**/*.ts'],
      }),
    );
    writeFileSync(path.join(tmpDir, 'scripts', 'knip-baseline.json'), JSON.stringify({ exports: 0, types: 0 }));
    writeFileSync(path.join(tmpDir, 'src', 'index.ts'), 'console.log("ok");\n');
    writeFileSync(path.join(tmpDir, 'tests', 'basic.test.ts'), 'import "../src/index.ts";\n');

    const okRes = spawnSync(process.execPath, [SCRIPT, '--cwd', tmpDir], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    });
    assert.equal(okRes.status, 0, okRes.stderr);

    // 1. 新增完全孤儿死文件
    writeFileSync(path.join(tmpDir, 'src', 'orphan.ts'), 'export const dead = 1;\n');
    const badRes = spawnSync(process.execPath, [SCRIPT, '--cwd', tmpDir], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    });
    assert.notEqual(badRes.status, 0, '新增孤儿死文件必须失败');
    assert.match(badRes.stderr, /orphan\.ts/);
    rmSync(path.join(tmpDir, 'src', 'orphan.ts'));

    // 2. 仅被 tests/ 导入、0 生产消费的死生产文件必须被 --production 图拦截
    writeFileSync(path.join(tmpDir, 'src', 'test-only-dead.ts'), 'export const ghost = 42;\n');
    writeFileSync(
      path.join(tmpDir, 'tests', 'basic.test.ts'),
      'import "../src/index.ts";\nimport { ghost } from "../src/test-only-dead.ts";\nconsole.log(ghost);\n',
    );
    const prodDeadRes = spawnSync(process.execPath, [SCRIPT, '--cwd', tmpDir], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    });
    assert.notEqual(prodDeadRes.status, 0, '仅被测试养活的死生产文件必须失败');
    assert.match(prodDeadRes.stderr, /\[production\].*test-only-dead\.ts/);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('check-knip --verify-ratchet：篡改抬高基线、剥离 ! 标记、扩大 ignore、缩小 project、降级 rules 或 AST 绕过 hardChecks 必须报红', () => {
  const validScript = [
    "const prodReport = runKnipJson(['--production']);",
    'const prodFiles = collectReportFiles(prodReport);',
    'const allFiles = [...new Set([...regularFiles, ...prodFiles])];',
    "const hardChecks = [['files', allFiles], ['dependencies', collectItems('dependencies')], ['devDependencies', collectItems('devDependencies')], ['unlisted', collectItems('unlisted')], ['unresolved', collectItems('unresolved')], ['binaries', collectItems('binaries')]];",
    'const failures = [];',
    'for (const [label, items] of hardChecks) { if (items.length > 0) { failures.push(label); } }',
  ].join('\n');
  const baseConfig = {
    entry: ['src/index.ts!'],
    project: ['src/**/*.ts!'],
    ignore: ['fixtures/**'],
    ignoreDependencies: ['shadcn'],
    ignoreBinaries: ['diff'],
  };
  const tmpDir = initGitFixture({
    'knip.json': JSON.stringify(baseConfig, null, 2),
    'scripts/knip-baseline.json': JSON.stringify({ exports: 225, types: 91 }, null, 2),
    'scripts/check-knip.mjs': validScript,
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
    assert.match(ruleRes.stderr, /project 剥离或移除了生产标记/);
    assert.match(ruleRes.stderr, /rules\.files 新增降级配置/);

    // ④ 剥离 entry / project 已有生产 ! 标记
    writeFileSync(
      path.join(tmpDir, 'knip.json'),
      JSON.stringify({ ...baseConfig, entry: ['src/index.ts'], project: ['src/**/*.ts'] }, null, 2),
    );
    const stripBangRes = spawnSync(process.execPath, [SCRIPT, '--verify-ratchet', '--base=HEAD', '--cwd', tmpDir], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    });
    assert.notEqual(stripBangRes.status, 0);
    assert.match(stripBangRes.stderr, /entry 剥离或移除了生产标记 \(!\): src\/index\.ts!/);
    assert.match(stripBangRes.stderr, /project 剥离或移除了生产标记 \(!\): src\/\*\*\/\*\.ts!/);
    writeFileSync(path.join(tmpDir, 'knip.json'), JSON.stringify(baseConfig, null, 2));

    // ⑤ 删除 hardChecks 数组
    writeFileSync(path.join(tmpDir, 'scripts/check-knip.mjs'), 'if (items.length > 0) process.exit(1);\n');
    const stripRes = spawnSync(process.execPath, [SCRIPT, '--verify-ratchet', '--base=HEAD', '--cwd', tmpDir], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    });
    assert.notEqual(stripRes.status, 0);
    assert.match(stripRes.stderr, /缺失 hardChecks 数组定义/);

    // ⑥ 扩容 knip.json#entry（防将死文件伪装成入口）
    writeFileSync(path.join(tmpDir, 'scripts/check-knip.mjs'), validScript);
    writeFileSync(
      path.join(tmpDir, 'knip.json'),
      JSON.stringify({ ...baseConfig, entry: ['src/index.ts!', 'src/dead.ts!'] }, null, 2),
    );
    const entryRes = spawnSync(process.execPath, [SCRIPT, '--verify-ratchet', '--base=HEAD', '--cwd', tmpDir], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    });
    assert.notEqual(entryRes.status, 0);
    assert.match(entryRes.stderr, /entry 新增了未授权入口: src\/dead\.ts!/);
    writeFileSync(path.join(tmpDir, 'knip.json'), JSON.stringify(baseConfig, null, 2));

    // ⑦ AST 绕过向量 1：['files', []] 空数组替换 allFiles
    writeFileSync(
      path.join(tmpDir, 'scripts/check-knip.mjs'),
      validScript.replace("['files', allFiles]", "['files', []]"),
    );
    const emptyFilesRes = spawnSync(process.execPath, [SCRIPT, '--verify-ratchet', '--base=HEAD', '--cwd', tmpDir], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    });
    assert.notEqual(emptyFilesRes.status, 0);
    assert.match(emptyFilesRes.stderr, /hardChecks\['files'\] 必须绑定 allFiles/);

    // ⑧ AST 绕过向量 2：假函数死分支掩护 + 循环体内改 > 999
    writeFileSync(
      path.join(tmpDir, 'scripts/check-knip.mjs'),
      [
        "const prodReport = runKnipJson(['--production']);",
        'const prodFiles = collectReportFiles(prodReport);',
        'const allFiles = [...new Set([...regularFiles, ...prodFiles])];',
        "const hardChecks = [['files', allFiles], ['dependencies', collectItems('dependencies')], ['devDependencies', collectItems('devDependencies')], ['unlisted', collectItems('unlisted')], ['unresolved', collectItems('unresolved')], ['binaries', collectItems('binaries')]];",
        'const failures = [];',
        'function decoy(items) { if (items.length > 0) { failures.push("fake"); } }',
        'for (const [label, items] of hardChecks) { if (items.length > 999) { failures.push(label); } }',
      ].join('\n'),
    );
    const decoyRes = spawnSync(process.execPath, [SCRIPT, '--verify-ratchet', '--base=HEAD', '--cwd', tmpDir], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    });
    assert.notEqual(decoyRes.status, 0);
    assert.match(
      decoyRes.stderr,
      /缺失 hardChecks 循环体内有效的 if \(items\.length > 0\) \{ failures\.push\(\.\.\.\); \} 硬门/,
    );

    // ⑨ AST 绕过向量 3：空 if (items.length > 0) {} 分支体
    writeFileSync(
      path.join(tmpDir, 'scripts/check-knip.mjs'),
      validScript.replace('failures.push(label);', '/* noop */'),
    );
    const emptyBodyRes = spawnSync(process.execPath, [SCRIPT, '--verify-ratchet', '--base=HEAD', '--cwd', tmpDir], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    });
    assert.notEqual(emptyBodyRes.status, 0);
    assert.match(
      emptyBodyRes.stderr,
      /缺失 hardChecks 循环体内有效的 if \(items\.length > 0\) \{ failures\.push\(\.\.\.\); \} 硬门/,
    );
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
