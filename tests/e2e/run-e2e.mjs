#!/usr/bin/env node
/**
 * Phase G2-W2 常驻 Electron 复杂持续 E2E 统一运行器。
 *
 * 用法：
 *   node ./tests/e2e/run-e2e.mjs                  # 运行全部 5 条套件
 *   node ./tests/e2e/run-e2e.mjs e2e-1            # 仅运行匹配名称的子集
 *   node ./tests/e2e/run-e2e.mjs e2e-1 e2e-3      # 运行指定多条
 */
import path from 'node:path';
import { ensureFreshBuildArtifacts, resolveElectronBinary, runElectronSuiteProcess } from './e2e-harness.mjs';

const SUITES = [
  {
    name: 'e2e-1-spaces-focus-ime',
    file: 'e2e-1-spaces-focus-ime.mjs',
    budgetMs: 60_000,
  },
  {
    name: 'e2e-2-proxy-interceptor-cold-env',
    file: 'e2e-2-proxy-interceptor-cold-env.mjs',
    budgetMs: 45_000,
  },
  {
    name: 'e2e-3-crash-recovery-safemode-ledger',
    file: 'e2e-3-crash-recovery-safemode-ledger.mjs',
    budgetMs: 75_000,
  },
  {
    name: 'e2e-4-plugin3-ecosystem-safety',
    file: 'e2e-4-plugin3-ecosystem-safety.mjs',
    budgetMs: 75_000,
  },
  {
    name: 'e2e-5-cli-rpc-matrix-and-bench-smoke',
    file: 'e2e-5-cli-rpc-matrix-and-bench-smoke.mjs',
    budgetMs: 75_000,
  },
];

async function main() {
  const filters = process.argv.slice(2).filter((arg) => !arg.startsWith('-'));
  const selected =
    filters.length > 0
      ? SUITES.filter((suite) => filters.some((f) => suite.name.includes(f) || suite.file.includes(f)))
      : SUITES;

  if (selected.length === 0) {
    console.error(`[e2e-runner] 未匹配任何套件：${filters.join(', ')}`);
    process.exit(2);
  }

  await ensureFreshBuildArtifacts();
  const electronBin = resolveElectronBinary();

  const results = [];
  for (const suite of selected) {
    const scriptPath = path.join(import.meta.dirname, suite.file);
    console.log(`\n[e2e-runner] ▶ 开始 ${suite.name}（预算 ${Math.round(suite.budgetMs / 1000)}s）`);
    const result = await runElectronSuiteProcess({
      name: suite.name,
      scriptPath,
      budgetMs: suite.budgetMs,
      electronBin,
    });
    results.push(result);
    const assertions = typeof result.report?.assertions === 'number' ? result.report.assertions : '?';
    if (result.ok) {
      console.log(`[e2e-runner] ✓ 通过 ${suite.name}（${result.elapsedMs}ms，assertions=${assertions}）`);
    } else {
      console.error(
        `[e2e-runner] ✗ 失败 ${suite.name}（exitCode=${result.exitCode}, timedOut=${result.timedOut}, ${result.elapsedMs}ms）`,
      );
      if (result.stderrTail) console.error(result.stderrTail);
      if (result.stdoutTail) console.error(result.stdoutTail);
    }
  }

  console.log('\n[e2e-runner] 汇总：');
  for (const r of results) {
    const assertions = typeof r.report?.assertions === 'number' ? r.report.assertions : '?';
    console.log(`  - ${r.ok ? 'PASS' : 'FAIL'} ${r.name}: ${r.elapsedMs}ms, assertions=${assertions}`);
  }

  const failed = results.filter((r) => !r.ok);
  if (failed.length > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('[e2e-runner] 致命错误:', err instanceof Error ? (err.stack ?? err.message) : String(err));
  process.exit(1);
});
