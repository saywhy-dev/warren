#!/usr/bin/env node
/**
 * 双官方内置插件 90+ 专项 19 项真机 Electron 验收运行器。
 * 保持 `tests/e2e/run-e2e.mjs` 默认 5 条常驻套件契约不变。
 *
 * 用法：
 *   node ./tests/e2e/run-builtin-plugins-e2e.mjs
 *   node ./tests/e2e/run-builtin-plugins-e2e.mjs account
 *   node ./tests/e2e/run-builtin-plugins-e2e.mjs whistle
 */
import path from 'node:path';
import { ensureFreshBuildArtifacts, resolveElectronBinary, runElectronSuiteProcess } from './e2e-harness.mjs';

const SUITES = [
  {
    name: 'e2e-plugins-account-90plus',
    file: 'e2e-plugins-account-90plus.mjs',
    budgetMs: 75_000,
  },
  {
    name: 'e2e-plugins-whistle-90plus',
    file: 'e2e-plugins-whistle-90plus.mjs',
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
    console.error(`[builtin-plugins-e2e] 未匹配任何套件：${filters.join(', ')}`);
    process.exit(2);
  }

  await ensureFreshBuildArtifacts();
  const electronBin = resolveElectronBinary();

  const results = [];
  for (const suite of selected) {
    const scriptPath = path.join(import.meta.dirname, suite.file);
    console.log(`\n[builtin-plugins-e2e] ▶ 开始 ${suite.name}（预算 ${Math.round(suite.budgetMs / 1000)}s）`);
    const result = await runElectronSuiteProcess({
      name: suite.name,
      scriptPath,
      budgetMs: suite.budgetMs,
      electronBin,
    });
    results.push(result);
    const assertions = typeof result.report?.assertions === 'number' ? result.report.assertions : '?';
    if (result.ok) {
      console.log(`[builtin-plugins-e2e] ✓ 通过 ${suite.name}（${result.elapsedMs}ms，assertions=${assertions}）`);
    } else {
      console.error(
        `[builtin-plugins-e2e] ✗ 失败 ${suite.name}（exitCode=${result.exitCode}, timedOut=${result.timedOut}, ${result.elapsedMs}ms）`,
      );
      if (result.stderrTail) console.error(result.stderrTail);
      if (result.stdoutTail) console.error(result.stdoutTail);
    }
  }

  console.log('\n[builtin-plugins-e2e] 汇总：');
  for (const r of results) {
    const assertions = typeof r.report?.assertions === 'number' ? r.report.assertions : '?';
    console.log(`  - ${r.ok ? 'PASS' : 'FAIL'} ${r.name}: ${r.elapsedMs}ms, assertions=${assertions}`);
  }

  if (results.some((r) => !r.ok)) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('[builtin-plugins-e2e] 致命错误:', err instanceof Error ? (err.stack ?? err.message) : String(err));
  process.exit(1);
});
