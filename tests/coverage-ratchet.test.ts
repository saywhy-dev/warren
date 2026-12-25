import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  BUCKET_NAMES,
  MANDATORY_CORE_FILES,
  classifyBucket,
  computeCoverageReport,
  parseAndMergeLcov,
} from '../scripts/check-coverage-ratchet.mjs';

const SCRIPT_PATH = path.resolve(import.meta.dirname, '..', 'scripts', 'check-coverage-ratchet.mjs');

void test('coverage-ratchet: 未被 LCOV 引用的有可执行语句文件计入 0 覆盖分母，纯类型文件跳过', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'w-cov-'));
  try {
    await mkdir(path.join(tmpDir, 'src/shared'), { recursive: true });
    await writeFile(path.join(tmpDir, 'src/shared/covered.ts'), 'export const a = 1;\nexport const b = 2;\n', 'utf8');
    await writeFile(
      path.join(tmpDir, 'src/shared/unimported.ts'),
      'export function dead(x: number): number {\n  return x + 1;\n}\n',
      'utf8',
    );
    await writeFile(
      path.join(tmpDir, 'src/shared/types-only.ts'),
      'export type Foo = { id: string };\nexport interface Bar { ok: boolean }\n',
      'utf8',
    );
    await writeFile(
      path.join(tmpDir, 'src/shared/runtime-ns.ts'),
      'export namespace Rt {\n  export const x = 1;\n}\n',
      'utf8',
    );

    const lcov = ['TN:', 'SF:src/shared/covered.ts', 'DA:1,1', 'DA:2,1', 'end_of_record'].join('\n');

    const map = parseAndMergeLcov([lcov], tmpDir);
    const report = computeCoverageReport(tmpDir, map);

    assert.equal(report.typeOnlySkipped.includes('src/shared/types-only.ts'), true);
    assert.equal(
      report.typeOnlySkipped.includes('src/shared/runtime-ns.ts'),
      false,
      '非 declare 的运行时 namespace 不可被误判为纯类型',
    );
    const buckets = report.buckets as Record<
      string,
      { files: number; missingFiles: number; covered: number; total: number; pct: number }
    >;
    assert.equal(buckets['src/shared']!.files, 3, 'unimported.ts 与 runtime-ns.ts 均必须计入磁盘分母');
    assert.equal(buckets['src/shared']!.missingFiles, 2);
    assert.equal(buckets['src/shared']!.covered, 2);
    assert.equal(buckets['src/shared']!.total, 8);
    assert.equal(buckets['src/shared']!.pct, 25, '未 import 的可执行文件必须拉低覆盖率至 25%');
    assert.equal(report.fileStats.get('src/shared/unimported.ts')?.missingFromLcov, true);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

void test('coverage-ratchet: 双路 LCOV 合并取并集 & 15 桶互斥分类完整', () => {
  const unitLcov = ['SF:src/shared/m.ts', 'DA:1,1', 'DA:2,0', 'end_of_record'].join('\n');
  const uiLcov = ['SF:src/shared/m.ts', 'DA:1,0', 'DA:2,3', 'end_of_record'].join('\n');
  const merged = parseAndMergeLcov([unitLcov, uiLcov], '/repo');
  assert.equal(merged.get('src/shared/m.ts')?.get(1), 1);
  assert.equal(merged.get('src/shared/m.ts')?.get(2), 3);

  assert.equal(BUCKET_NAMES.length, 15);
  assert.equal(classifyBucket('src/main/browser/ops/webmcp.ts'), 'src/main/browser/ops');
  assert.equal(classifyBucket('src/main/browser/snapshot.ts'), 'src/main/browser');
  assert.equal(classifyBucket('src/main/plugins/api/net.ts'), 'src/main/plugins/api');
  assert.equal(classifyBucket('src/main/plugins/compat.ts'), 'src/main/plugins');
  assert.equal(classifyBucket('src/main/rpc.ts'), 'src/main (root)');
  assert.equal(classifyBucket('src/main/rpc/plugin.ts'), 'src/main/rpc');
  assert.equal(classifyBucket('src/renderer/state/store.ts'), 'src/renderer/state+lib');
  assert.equal(classifyBucket('src/renderer/components/App.tsx'), 'src/renderer/app+features+components');
  assert.ok(MANDATORY_CORE_FILES.length >= 28);
});

void test('coverage-ratchet --verify-ratchet: 默认 HEAD~1、无效 ref Fail-Closed 与脚本受控常量防篡改', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'w-cov-git-'));
  try {
    execFileSync('git', ['init', '-b', 'main'], { cwd: tmpDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.test'], { cwd: tmpDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: tmpDir, stdio: 'ignore' });
    await mkdir(path.join(tmpDir, 'scripts'), { recursive: true });

    const baselinePath = path.join(tmpDir, 'scripts', 'coverage-baseline.json');
    const localScriptPath = path.join(tmpDir, 'scripts', 'check-coverage-ratchet.mjs');
    const realScriptSource = await readFile(SCRIPT_PATH, 'utf8');
    const makeBase = () => ({
      schemaVersion: 1,
      overall: { minLinePct: 60 },
      excludedPatterns: ['\\.d\\.(?:ts|mts|cts)$', '^src/renderer/components/ui-reference(/|$)'],
      excludedFiles: ['src/renderer/components/plugin-fluent-icons.ts'],
      buckets: Object.fromEntries(BUCKET_NAMES.map((name) => [name, { minLinePct: 50 }])),
      mandatoryCoreFiles: Object.fromEntries(MANDATORY_CORE_FILES.map((file) => [file, { minLinePct: 40 }])),
    });

    await writeFile(localScriptPath, realScriptSource, 'utf8');
    await writeFile(baselinePath, JSON.stringify(makeBase(), null, 2), 'utf8');
    execFileSync('git', ['add', '.'], { cwd: tmpDir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'base'], { cwd: tmpDir, stdio: 'ignore' });

    // 第二次提交形成真实 HEAD~1，用于验证不传 --base 时默认对比 HEAD~1
    await writeFile(path.join(tmpDir, 'README.md'), 'touch\n', 'utf8');
    execFileSync('git', ['add', 'README.md'], { cwd: tmpDir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'head'], { cwd: tmpDir, stdio: 'ignore' });

    // 0. 不传 --base：下调 overall / bucket / core 均必须被默认 HEAD~1 拦截
    const loweredOverall = makeBase();
    loweredOverall.overall.minLinePct = 59.5;
    await writeFile(baselinePath, JSON.stringify(loweredOverall, null, 2), 'utf8');
    const r0 = spawnSync(process.execPath, [SCRIPT_PATH, `--root=${tmpDir}`, '--verify-ratchet'], {
      encoding: 'utf8',
    });
    assert.notEqual(r0.status, 0);
    assert.match(r0.stderr, /overall\.minLinePct/);

    // 1. 下调某桶底线 → 必败
    const lowered = makeBase();
    lowered.buckets['src/shared']!.minLinePct = 49.9;
    await writeFile(baselinePath, JSON.stringify(lowered, null, 2), 'utf8');
    const r1 = spawnSync(process.execPath, [SCRIPT_PATH, `--root=${tmpDir}`, '--verify-ratchet', '--base=HEAD'], {
      encoding: 'utf8',
    });
    assert.notEqual(r1.status, 0);
    assert.match(r1.stderr, /棘轮回退/);

    // 2. 删除某核心文件 → 必败
    const removedCore = makeBase();
    delete removedCore.mandatoryCoreFiles['src/main/rpc.ts'];
    await writeFile(baselinePath, JSON.stringify(removedCore, null, 2), 'utf8');
    const r2 = spawnSync(process.execPath, [SCRIPT_PATH, `--root=${tmpDir}`, '--verify-ratchet', '--base=HEAD'], {
      encoding: 'utf8',
    });
    assert.notEqual(r2.status, 0);
    assert.match(r2.stderr, /src\/main\/rpc\.ts/);

    // 3. 扩大 baseline 排除表 → 必败
    const expanded = makeBase();
    expanded.excludedFiles.push('src/main/rpc.ts');
    await writeFile(baselinePath, JSON.stringify(expanded, null, 2), 'utf8');
    const r3 = spawnSync(process.execPath, [SCRIPT_PATH, `--root=${tmpDir}`, '--verify-ratchet', '--base=HEAD'], {
      encoding: 'utf8',
    });
    assert.notEqual(r3.status, 0);
    assert.match(r3.stderr, /未授权扩展排除文件|新增排除文件/);

    // 4. 恢复 baseline，仅篡改脚本自身 STATIC_EXCLUDED_FILES → 必须被 [ratchet-tamper] 拦截
    await writeFile(baselinePath, JSON.stringify(makeBase(), null, 2), 'utf8');
    const tamperedExclude = realScriptSource.replace(
      "export const STATIC_EXCLUDED_FILES = ['src/renderer/components/plugin-fluent-icons.ts'];",
      "export const STATIC_EXCLUDED_FILES = ['src/renderer/components/plugin-fluent-icons.ts', 'src/main/rpc.ts'];",
    );
    await writeFile(localScriptPath, tamperedExclude, 'utf8');
    const r4 = spawnSync(process.execPath, [SCRIPT_PATH, `--root=${tmpDir}`, '--verify-ratchet', '--base=HEAD'], {
      encoding: 'utf8',
    });
    assert.notEqual(r4.status, 0);
    assert.match(r4.stderr, /ratchet-tamper/);
    assert.match(r4.stderr, /STATIC_EXCLUDED_FILES/);

    // 5. 篡改脚本自身缩减 MANDATORY_CORE_FILES → 必败
    const tamperedCore = realScriptSource.replace("  'src/main/rpc.ts',\n", '');
    await writeFile(localScriptPath, tamperedCore, 'utf8');
    const r5 = spawnSync(process.execPath, [SCRIPT_PATH, `--root=${tmpDir}`, '--verify-ratchet', '--base=HEAD'], {
      encoding: 'utf8',
    });
    assert.notEqual(r5.status, 0);
    assert.match(r5.stderr, /MANDATORY_CORE_FILES/);

    // 6. 篡改脚本自身扩大 STATIC_EXCLUDED_PATTERNS → 必败
    const tamperedPat = realScriptSource.replace(
      "'^src/renderer/components/ui-reference(/|$)'",
      () => "'^src/renderer/components/ui-reference(/|$)', '^src/main/rpc\\\\.ts$'",
    );
    await writeFile(localScriptPath, tamperedPat, 'utf8');
    const r6 = spawnSync(process.execPath, [SCRIPT_PATH, `--root=${tmpDir}`, '--verify-ratchet', '--base=HEAD'], {
      encoding: 'utf8',
    });
    assert.notEqual(r6.status, 0);
    assert.match(r6.stderr, /STATIC_EXCLUDED_PATTERNS/);

    // 6b. 篡改脚本自身上调 WRITE_BASELINE_JITTER_MARGIN_PCT → 必败
    const tamperedMargin = realScriptSource.replace(
      'const WRITE_BASELINE_JITTER_MARGIN_PCT = 0.5;',
      'const WRITE_BASELINE_JITTER_MARGIN_PCT = 0.6;',
    );
    await writeFile(localScriptPath, tamperedMargin, 'utf8');
    const r6b = spawnSync(process.execPath, [SCRIPT_PATH, `--root=${tmpDir}`, '--verify-ratchet', '--base=HEAD'], {
      encoding: 'utf8',
    });
    assert.notEqual(r6b.status, 0);
    assert.match(r6b.stderr, /WRITE_BASELINE_JITTER_MARGIN_PCT/);

    // 7. 传入不存在的 --base=nonexistent-ref → Fail-Closed exit(1)
    await writeFile(localScriptPath, realScriptSource, 'utf8');
    const r7 = spawnSync(
      process.execPath,
      [SCRIPT_PATH, `--root=${tmpDir}`, '--verify-ratchet', '--base=nonexistent-ref'],
      { encoding: 'utf8' },
    );
    assert.notEqual(r7.status, 0);
    assert.match(r7.stderr, /Fail-Closed|无法解析基线提交/);

    // 8. 合法不变基线与脚本（不传 --base 默认 HEAD~1）→ 必过
    const r8 = spawnSync(process.execPath, [SCRIPT_PATH, `--root=${tmpDir}`, '--verify-ratchet'], {
      encoding: 'utf8',
    });
    assert.equal(r8.status, 0);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});
