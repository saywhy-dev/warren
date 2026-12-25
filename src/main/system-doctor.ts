import { stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { SystemDiagnosticCheck, SystemDiagnosticsReport } from '../shared/types.ts';
import { skillStatus } from './agent-integration.ts';
import type { EnvironmentManager } from './environments.ts';
import type { PluginHost } from './plugins/host.ts';
import type { Store } from './store.ts';
import { ignoreExpectedCleanupError } from '../shared/expected-error.ts';

export interface CollectSystemDiagnosticsInput {
  appVersion: string;
  dataDir: string;
  coreDir: string;
  socketPath: string;
  runtimeFile: string;
  skillSourceDir: string;
  db: DatabaseSync;
  store: Pick<Store, 'list' | 'listGroups' | 'events'>;
  manager: Pick<EnvironmentManager, 'list' | 'maxRunning' | 'hasActiveAgentLease'>;
  plugins: Pick<PluginHost, 'list'> & Partial<Pick<PluginHost, 'skillEntries'>>;
  /** 可选：覆盖用户 home 目录（供单测隔离外部环境）。 */
  homeDir?: string;
}

async function fileSize(filePath: string): Promise<number | null> {
  try {
    const info = await stat(filePath);
    return info.size;
  } catch (err) {
    ignoreExpectedCleanupError(err, 'enoent', { context: 'system-doctor:fileSize' });
    return null;
  }
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

/** 采集全局脱敏系统诊断报告（不包含任何凭据明文、Cookie 值或网页私密内容）。 */
export async function collectSystemDiagnostics(input: CollectSystemDiagnosticsInput): Promise<SystemDiagnosticsReport> {
  const checks: SystemDiagnosticCheck[] = [];

  // 1. SQLite 与 WAL 状态
  const dbPath = path.join(input.coreDir, 'warren.db');
  const walPath = path.join(input.coreDir, 'warren.db-wal');
  const [dbBytes, walBytes] = await Promise.all([fileSize(dbPath), fileSize(walPath)]);
  let journalMode = 'unknown';
  try {
    const row = input.db.prepare('PRAGMA journal_mode').get() as { journal_mode?: string } | undefined;
    if (row?.journal_mode) journalMode = String(row.journal_mode);
  } catch {
    journalMode = 'error';
  }
  checks.push({
    id: 'sqlite',
    label: '本地数据库引擎',
    status: journalMode === 'error' ? 'error' : dbBytes !== null ? 'ok' : 'warn',
    detail:
      journalMode === 'error'
        ? '本地数据库读取失败，请重启应用或检查数据目录权限'
        : `日志模式 ${journalMode} · 主库 ${dbBytes !== null ? formatBytes(dbBytes) : '内存/未知'}${walBytes !== null ? ` · 变更日志 ${formatBytes(walBytes)}` : ''}`,
  });

  // 2. Agent 本地通信通道与运行时凭证
  const [sockSize, runtimeSize] = await Promise.all([fileSize(input.socketPath), fileSize(input.runtimeFile)]);
  checks.push({
    id: 'rpc',
    label: 'Agent 本地通信服务',
    status: sockSize !== null && runtimeSize !== null ? 'ok' : 'warn',
    detail:
      sockSize !== null && runtimeSize !== null
        ? `本地通信通道已就绪（${input.socketPath}）`
        : '本地通信通道或运行凭证尚未落盘，请重启应用重试',
  });

  // 3. 环境池状态（必须读 manager 运行时列表，store.list() 的持久化 status 恒为 stopped）
  const envs = input.manager.list();
  const running = envs.filter((env) => env.status === 'running').length;
  const dormant = envs.filter((env) => env.status === 'dormant').length;
  const erroredEnvs = envs.filter((env) => Boolean(env.error)).length;
  checks.push({
    id: 'environments',
    label: '浏览器环境池',
    status: erroredEnvs > 0 ? 'warn' : 'ok',
    detail: `共 ${envs.length} 个环境 · 运行中 ${running} / 休眠 ${dormant}（上限 ${input.manager.maxRunning || '不限'}）${input.manager.hasActiveAgentLease() ? ' · Agent 持权中' : ''}`,
  });

  // 4. 内置 Skill 同步状态（补传当前已启用插件 Skill 列表，与 agent:skills 保持同一口径）
  const pluginSkillEntries = input.plugins.skillEntries
    ? await input.plugins.skillEntries().catch((error) => {
        console.warn('[system-doctor] 读取插件 Skill 列表失败:', error instanceof Error ? error.message : error);
        return [];
      })
    : [];
  const skills = await skillStatus(input.homeDir ?? os.homedir(), input.skillSourceDir, pluginSkillEntries).catch(
    (error) => {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        console.warn('[system-doctor] 检测 Skill 状态失败:', error instanceof Error ? error.message : error);
      }
      return [];
    },
  );
  const installedCount = skills.filter((item) => item.installed).length;
  const outdatedCount = skills.filter((item) => item.installed && item.upToDate === false).length;
  checks.push({
    id: 'skills',
    label: 'CLI Skill 接入状态',
    status: installedCount === 0 || outdatedCount > 0 ? 'warn' : 'ok',
    detail:
      skills.length === 0
        ? '未检测到 Skill 目录'
        : `${installedCount}/${skills.length} 个 Agent 目录已安装${outdatedCount > 0 ? `（${outdatedCount} 处待更新）` : ''}`,
  });

  // 5. 插件宿主与运行时边界
  const plugins = await input.plugins.list().catch((error) => {
    console.warn('[system-doctor] 读取插件列表失败:', error instanceof Error ? error.message : error);
    return [];
  });
  const enabledPlugins = plugins.filter((item) => item.enabled).length;
  const erroredPlugins = plugins.filter((item) => item.status === 'error').length;
  const hostPlugins = plugins.filter((item) => item.enabled && item.runtime === 'host').length;
  checks.push({
    id: 'plugins',
    label: '插件工作进程',
    status: erroredPlugins > 0 ? 'warn' : 'ok',
    detail: `已安装 ${plugins.length} 个 · 运行中 ${enabledPlugins}${hostPlugins > 0 ? `（含 ${hostPlugins} 个宿主进程插件）` : ''}${erroredPlugins > 0 ? ` · ${erroredPlugins} 个存在异常` : ''}`,
  });

  return {
    generatedAt: new Date().toISOString(),
    appVersion: input.appVersion,
    electronVersion: process.versions.electron ?? 'unknown',
    nodeVersion: process.versions.node,
    platform: `${process.platform} (${process.arch})`,
    dataDir: input.dataDir,
    checks,
  };
}
