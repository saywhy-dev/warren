/**
 * 离线安全模式逃生命令：`warren plugin safe-mode [status|on|off] [--json]`。
 *
 * 直接读写 `<WARREN_HOME>/safe-mode.json` 与 `<WARREN_HOME>/boot-sentinel.json`，
 * 无需 Electron 宿主运行，纯 `node:*` 实现，零 `src/` 导入。
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { print } from '../formatters.mjs';
import { warrenPaths } from '../paths.mjs';

function readJsonOrNull(filePath) {
  if (!existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch (error) {
    console.warn(`[plugin safe-mode] 解析 ${filePath} 失败:`, error instanceof Error ? error.message : String(error));
    return null;
  }
}

function readSafeModeState(homeDir) {
  const flagFile = path.join(homeDir, 'safe-mode.json');
  const sentinelFile = path.join(homeDir, 'boot-sentinel.json');
  const flag = readJsonOrNull(flagFile);
  const sentinel = readJsonOrNull(sentinelFile);
  const rawCount = sentinel?.consecutiveUnreadyBoots;
  const consecutiveUnreadyBoots =
    typeof rawCount === 'number' && Number.isFinite(rawCount) && rawCount > 0 ? Math.floor(rawCount) : 0;
  return {
    homeDir,
    active: flag?.enabled === true,
    enabled: flag?.enabled === true,
    ...(typeof flag?.reason === 'string' && flag.reason ? { reason: flag.reason } : {}),
    consecutiveUnreadyBoots,
    source: 'disk',
    flagFile,
    sentinelFile,
  };
}

function formatSafeModeStatus(state) {
  const mode = state.enabled ? `开启${state.reason ? ` (${state.reason})` : ''}` : '关闭';
  return `安全模式: ${mode} | 连续未就绪启动: ${state.consecutiveUnreadyBoots} | 数据根: ${state.homeDir}`;
}

export async function handlePluginSafeMode({ args, asJson, call }) {
  const action = (args[2] ?? 'status').toLowerCase();
  const { home } = warrenPaths();
  if (action === 'status') {
    const diskState = readSafeModeState(home);
    if (typeof call === 'function') {
      try {
        const live = await call('system.safeModeStatus');
        if (live && typeof live === 'object') {
          const active = live.active === true || live.enabled === true;
          const merged = {
            ...diskState,
            ...live,
            active,
            enabled: active,
            source: 'runtime',
          };
          print(merged, asJson, formatSafeModeStatus);
          return 0;
        }
      } catch (error) {
        const code = String(error?.code ?? '');
        const msg = error instanceof Error ? error.message : String(error);
        const isExpectedOffline =
          /^(ENOENT|ECONNREFUSED|EPIPE|CORE_OFFLINE|RPC_UNAVAILABLE|UNKNOWN_METHOD)$/i.test(code) ||
          /not running|未运行|ENOENT|ECONNREFUSED/i.test(msg);
        if (!isExpectedOffline) {
          console.warn(`[plugin safe-mode] 查询在线状态失败，回退磁盘哨兵: ${msg}`);
        }
      }
    }
    print(diskState, asJson, formatSafeModeStatus);
    return 0;
  }
  if (action === 'on') {
    mkdirSync(home, { recursive: true });
    const record = { enabled: true, reason: 'cli', updatedAt: new Date().toISOString() };
    writeFileSync(path.join(home, 'safe-mode.json'), `${JSON.stringify(record, null, 2)}\n`, 'utf8');
    const state = readSafeModeState(home);
    print(state, asJson, (s) => `已开启安全模式（下次启动生效，未改动 plugins.enabled）。\n${formatSafeModeStatus(s)}`);
    return 0;
  }
  if (action === 'off') {
    mkdirSync(home, { recursive: true });
    const flagFile = path.join(home, 'safe-mode.json');
    if (existsSync(flagFile)) rmSync(flagFile, { force: true });
    const sentinel = {
      consecutiveUnreadyBoots: 0,
      lastAttemptAt: new Date().toISOString(),
      lastReadyAt: new Date().toISOString(),
    };
    writeFileSync(path.join(home, 'boot-sentinel.json'), `${JSON.stringify(sentinel, null, 2)}\n`, 'utf8');
    const state = readSafeModeState(home);
    print(
      state,
      asJson,
      (s) => `已关闭安全模式并清零启动崩溃计数（重启 Warren 后恢复原启用插件）。\n${formatSafeModeStatus(s)}`,
    );
    return 0;
  }
  console.error('用法: warren plugin safe-mode [status|on|off] [--json]');
  return 1;
}
