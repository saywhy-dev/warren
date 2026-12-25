#!/usr/bin/env node
/**
 * knip 死代码与依赖卫生硬门（含防篡改单向棘轮自锁）。
 *
 * 硬门禁（零容忍）：
 *   files === 0、dependencies === 0、devDependencies === 0、unlisted === 0、unresolved === 0、binaries === 0
 * 棘轮上限（只降不升，存量导出/类型契约锁定在 scripts/knip-baseline.json）：
 *   exports <= baseline.exports、types <= baseline.types
 *
 * 支持参数：
 *   --write-baseline      更新 scripts/knip-baseline.json（仅当硬门全 0 且不高于现有上限）
 *   --verify-ratchet      对比 --base=<ref> 校验基线、knip.json 豁免与 6 大清零硬门未被篡改放宽
 *   --base=<ref>          指定基线对比提交（也可写成 --base <ref>）
 *   --cwd <dir>           在指定目录运行（供单测在隔离夹具中验证报红路径）
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const args = process.argv.slice(2);
const writeBaseline = args.includes('--write-baseline');
const verifyRatchetMode = args.includes('--verify-ratchet');
const cwdIdx = args.indexOf('--cwd');
const targetRoot = cwdIdx >= 0 && args[cwdIdx + 1] ? path.resolve(args[cwdIdx + 1]) : REPO_ROOT;

/**
 * 解析 `--base=<ref>` 或 `--base <ref>`。
 * @param {string[]} argv
 * @returns {string | undefined}
 */
function parseBaseArg(argv) {
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token.startsWith('--base=')) {
      const value = token.slice('--base='.length).trim();
      return value || undefined;
    }
    if (token === '--base' && argv[i + 1]) {
      const value = argv[i + 1].trim();
      return value || undefined;
    }
  }
  return undefined;
}

/** @param {string} rootDir @param {string} ref */
function commitExists(rootDir, ref) {
  try {
    execFileSync('git', ['rev-parse', '--verify', `${ref}^{commit}`], {
      cwd: rootDir,
      stdio: ['ignore', 'ignore', 'ignore'],
    });
    return true;
  } catch {
    return false;
  }
}

/** @param {string} rootDir @param {string} ref @param {string} relPath */
function gitFileExists(rootDir, ref, relPath) {
  try {
    execFileSync('git', ['cat-file', '-e', `${ref}:${relPath}`], {
      cwd: rootDir,
      stdio: ['ignore', 'ignore', 'ignore'],
    });
    return true;
  } catch {
    return false;
  }
}

/** @param {string} rootDir @param {string} ref @param {string} relPath */
function readGitFile(rootDir, ref, relPath) {
  return execFileSync('git', ['show', `${ref}:${relPath}`], {
    cwd: rootDir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  });
}

/** @type {readonly string[]} */
const REQUIRED_ZERO_KEYS = ['files', 'dependencies', 'devDependencies', 'unlisted', 'unresolved', 'binaries'];

const RULE_SEVERITY = { off: 0, warn: 1, error: 2 };

/** @param {unknown} value @returns {string[]} */
function toStringArray(value) {
  return Array.isArray(value) ? value.filter((item) => typeof item === 'string') : [];
}

/**
 * 校验 `knip-baseline.json`、`knip.json` 与 `scripts/check-knip.mjs` 6 大清零项未被篡改放宽。
 * @param {string} rootDir
 * @param {string | undefined} explicitBase
 * @returns {{ ok: boolean; errors: string[]; message: string }}
 */
function runVerifyRatchet(rootDir, explicitBase) {
  const errors = [];
  const baseRef = explicitBase ?? (commitExists(rootDir, 'HEAD~1') ? 'HEAD~1' : 'HEAD');
  if (!commitExists(rootDir, baseRef)) {
    return { ok: false, errors: [`[ratchet-tamper] 指定的基线提交不存在: ${baseRef}`], message: '' };
  }

  const baselineRel = 'scripts/knip-baseline.json';
  const configRel = 'knip.json';
  const scriptRel = 'scripts/check-knip.mjs';
  const currBaselinePath = path.join(rootDir, baselineRel);
  const currConfigPath = path.join(rootDir, configRel);
  const currScriptPath = path.join(rootDir, scriptRel);

  // 1. 始终校验当前 check-knip.mjs 仍包含 6 大强制清零硬门
  if (!existsSync(currScriptPath)) {
    errors.push(`[ratchet-tamper] 缺失 ${scriptRel}`);
  } else {
    const currScript = readFileSync(currScriptPath, 'utf8');
    for (const key of REQUIRED_ZERO_KEYS) {
      if (!new RegExp(`['"]${key}['"]`).test(currScript)) {
        errors.push(`[ratchet-tamper] ${scriptRel} 缺失强制清零项: ${key}`);
      }
    }
    if (!/items\.length\s*>\s*0/.test(currScript)) {
      errors.push(`[ratchet-tamper] ${scriptRel} 缺失硬门零容忍判断 (items.length > 0)`);
    }
  }

  // 2. 对比历史 scripts/knip-baseline.json（只降不升）
  if (gitFileExists(rootDir, baseRef, baselineRel)) {
    if (!existsSync(currBaselinePath)) {
      errors.push(`[ratchet-tamper] 禁止删除 ${baselineRel}`);
    } else {
      const baseJson = JSON.parse(readGitFile(rootDir, baseRef, baselineRel));
      const currJson = JSON.parse(readFileSync(currBaselinePath, 'utf8'));
      for (const field of ['exports', 'types']) {
        if (typeof currJson[field] !== 'number' || !Number.isFinite(currJson[field])) {
          errors.push(`[ratchet-tamper] ${baselineRel}#${field} 必须是有限数字`);
        } else if (typeof baseJson[field] === 'number' && currJson[field] > baseJson[field]) {
          errors.push(`[ratchet-tamper] ${baselineRel} 上调了上限 ${field}: ${baseJson[field]} -> ${currJson[field]}`);
        }
      }
    }
  }

  // 3. 对比历史 knip.json：禁止扩大 ignore / ignoreDependencies / ignoreBinaries、缩小 project 或降级 rules
  if (gitFileExists(rootDir, baseRef, configRel)) {
    if (!existsSync(currConfigPath)) {
      errors.push(`[ratchet-tamper] 禁止删除 ${configRel}`);
    } else {
      const baseCfg = JSON.parse(readGitFile(rootDir, baseRef, configRel));
      const currCfg = JSON.parse(readFileSync(currConfigPath, 'utf8'));
      for (const listField of ['ignore', 'ignoreDependencies', 'ignoreBinaries']) {
        const baseSet = new Set(toStringArray(baseCfg[listField]));
        for (const item of toStringArray(currCfg[listField])) {
          if (!baseSet.has(item)) {
            errors.push(`[ratchet-tamper] ${configRel}#${listField} 新增了未授权豁免: ${item}`);
          }
        }
      }
      const currProject = new Set(toStringArray(currCfg.project));
      for (const item of toStringArray(baseCfg.project)) {
        if (!currProject.has(item)) {
          errors.push(`[ratchet-tamper] ${configRel}#project 移除了覆盖范围: ${item}`);
        }
      }
      const baseRules = baseCfg.rules && typeof baseCfg.rules === 'object' ? baseCfg.rules : {};
      const currRules = currCfg.rules && typeof currCfg.rules === 'object' ? currCfg.rules : {};
      for (const [rule, rawBase] of Object.entries(baseRules)) {
        const baseLevel = RULE_SEVERITY[String(rawBase)] ?? 2;
        const currRaw = Object.hasOwn(currRules, rule) ? currRules[rule] : 'error';
        const currLevel = RULE_SEVERITY[String(currRaw)] ?? 2;
        if (currLevel < baseLevel) {
          errors.push(`[ratchet-tamper] ${configRel}#rules.${rule} 降级: ${String(rawBase)} -> ${String(currRaw)}`);
        }
      }
      for (const [rule, rawCurr] of Object.entries(currRules)) {
        if (!Object.hasOwn(baseRules, rule)) {
          const currLevel = RULE_SEVERITY[String(rawCurr)] ?? 2;
          if (currLevel < RULE_SEVERITY.error) {
            errors.push(`[ratchet-tamper] ${configRel}#rules.${rule} 新增降级配置: ${String(rawCurr)}`);
          }
        }
      }
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    message: `knip --verify-ratchet (base=${baseRef}) 通过。`,
  };
}

if (verifyRatchetMode) {
  const result = runVerifyRatchet(targetRoot, parseBaseArg(args));
  if (!result.ok) {
    console.error(`knip --verify-ratchet 失败（${result.errors.length} 项）：\n  - ${result.errors.join('\n  - ')}`);
    process.exit(1);
  }
  console.log(result.message);
  process.exit(0);
}

const baselinePath = path.join(targetRoot, 'scripts', 'knip-baseline.json');
const knipBin = path.join(REPO_ROOT, 'node_modules', '.bin', process.platform === 'win32' ? 'knip.cmd' : 'knip');

if (!existsSync(knipBin)) {
  console.error(`check-knip: 找不到 knip 可执行文件: ${knipBin}`);
  process.exit(1);
}

const proc = spawnSync(knipBin, ['--reporter', 'json'], {
  cwd: targetRoot,
  encoding: 'utf8',
  maxBuffer: 16 * 1024 * 1024,
});

if (proc.error) {
  console.error(`check-knip: 运行 knip 失败: ${proc.error.message}`);
  process.exit(1);
}

const raw = (proc.stdout ?? '').trim();
if (!raw) {
  console.error(`check-knip: knip 未返回 JSON 输出 (status=${proc.status}):\n${proc.stderr ?? ''}`);
  process.exit(1);
}

let report;
try {
  report = JSON.parse(raw);
} catch (error) {
  console.error(`check-knip: 解析 knip JSON 失败: ${error instanceof Error ? error.message : String(error)}`);
  console.error(raw.slice(0, 1000));
  process.exit(1);
}

const issues = Array.isArray(report.issues) ? report.issues : [];

const collectItems = (key) => {
  const out = [];
  for (const issue of issues) {
    const list = issue?.[key];
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      out.push(`${issue.file}: ${item?.name ?? JSON.stringify(item)}`);
    }
  }
  return out;
};

const topFiles = Array.isArray(report.files) ? report.files.map(String) : [];
const issueFiles = collectItems('files');
const allFiles = [...topFiles, ...issueFiles];

/** @type {Array<[string, string[]]>} */
const hardChecks = [
  ['files', allFiles],
  ['dependencies', collectItems('dependencies')],
  ['devDependencies', collectItems('devDependencies')],
  ['unlisted', collectItems('unlisted')],
  ['unresolved', collectItems('unresolved')],
  ['binaries', collectItems('binaries')],
];

const exportItems = collectItems('exports');
const typeItems = collectItems('types');

const failures = [];
for (const [label, items] of hardChecks) {
  if (items.length > 0) {
    failures.push(`${label}=${items.length} (必须为 0):\n  - ${items.slice(0, 20).join('\n  - ')}`);
  }
}

/** @type {{ exports: number; types: number } | null} */
let baseline = null;
if (existsSync(baselinePath)) {
  try {
    baseline = JSON.parse(readFileSync(baselinePath, 'utf8'));
  } catch (error) {
    failures.push(`无法解析 ${baselinePath}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

if (writeBaseline) {
  if (failures.length > 0) {
    console.error(`check-knip: --write-baseline 拒绝（硬门未清零）:\n${failures.join('\n')}`);
    process.exit(1);
  }
  if (baseline) {
    if (exportItems.length > baseline.exports || typeItems.length > baseline.types) {
      console.error(
        `check-knip: 棘轮只降不升，拒绝上调基线 (exports: ${baseline.exports} -> ${exportItems.length}, types: ${baseline.types} -> ${typeItems.length})`,
      );
      process.exit(1);
    }
  }
  writeFileSync(
    baselinePath,
    `${JSON.stringify({ exports: exportItems.length, types: typeItems.length }, null, 2)}\n`,
    'utf8',
  );
  console.log(`check-knip: 已更新基线 ${baselinePath} (exports=${exportItems.length}, types=${typeItems.length})`);
  process.exit(0);
}

if (baseline) {
  if (exportItems.length > baseline.exports) {
    failures.push(`exports=${exportItems.length} 超过棘轮上限 ${baseline.exports}（请删除未消费导出）`);
  }
  if (typeItems.length > baseline.types) {
    failures.push(`types=${typeItems.length} 超过棘轮上限 ${baseline.types}（请删除未消费类型导出）`);
  }
}

if (failures.length > 0) {
  console.error(`check-knip: 校验失败\n${failures.join('\n')}`);
  process.exit(1);
}

const baselineInfo = baseline ? ` (baseline exports<=${baseline.exports}, types<=${baseline.types})` : '';
console.log(
  `check-knip: 校验通过 files=0 deps=0 devDeps=0 unlisted=0 unresolved=0 binaries=0 exports=${exportItems.length} types=${typeItems.length}${baselineInfo}`,
);
