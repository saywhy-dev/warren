/**
 * 纯 Node 零外部依赖插件打包命令：`warren plugin pack [dir] [--out <file>] [--json]`。
 *
 * 先执行 `plugin doctor` 静态体检；自动剔除 `.npmrc` / `.yarnrc` / `.yarnrc.yml` /
 * `data.db*` / `.git` 等敏感杂物；使用 `bin/lib/tar-pack.mjs` 生成确定性 `.tgz` 并输出 SHA-256。
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { print } from '../formatters.mjs';
import { buildDeterministicTgz } from '../lib/tar-pack.mjs';
import { runPluginDoctorChecks } from './plugin-doctor.mjs';

function formatPackResult(res) {
  const lines = [
    `已打包: ${res.outputFile}`,
    `  插件: ${res.pluginId}@${res.version}`,
    `  条目数: ${res.fileCount} | 大小: ${res.bytes} bytes`,
    `  SHA-256: ${res.sha256}`,
  ];
  if (res.excluded.length > 0) {
    lines.push(`  已自动剔除: ${res.excluded.join(', ')}`);
  }
  return lines.join('\n');
}

export async function handlePluginPack({ args, flags, asJson }) {
  const dir = path.resolve(args[2] ?? '.');
  const report = runPluginDoctorChecks(dir);
  if (!report.ok || !report.pkg) {
    print(
      { ok: false, dir, errors: report.errors, warnings: report.warnings },
      asJson,
      (payload) =>
        `打包前体检未通过 (${payload.dir}):\n${payload.errors.map((e) => `  [错误] ${e.code}: ${e.message}`).join('\n')}`,
    );
    return 1;
  }
  const pluginId = String(report.pkg.warren.id);
  const version = String(report.pkg.version ?? '0.0.0');
  const defaultOut = path.resolve(dir, `${pluginId}-${version}.tgz`);
  const outputFile = typeof flags.out === 'string' && flags.out.trim() ? path.resolve(flags.out.trim()) : defaultOut;

  let packed;
  try {
    packed = buildDeterministicTgz(dir, report.pkg, {
      includeNodeModules: false,
      includeSrc: false,
      collectAllIfNoFiles: true,
      rootLabel: dir,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    print({ ok: false, dir, error: message }, asJson, (p) => `打包失败: ${p.error}`);
    return 1;
  }

  mkdirSync(path.dirname(outputFile), { recursive: true });
  writeFileSync(outputFile, packed.gz);
  const result = {
    ok: true,
    pluginId,
    version,
    outputFile,
    sha256: packed.sha256,
    bytes: packed.bytes,
    fileCount: packed.fileCount,
    excluded: packed.skipped,
    warnings: report.warnings,
  };
  print(result, asJson, formatPackResult);
  return 0;
}
