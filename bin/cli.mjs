/**
 * Warren CLI 调度器：可独立导入测试的纯函数入口，不直接调用 `process.exit`。
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { detectCallerLabel } from './caller.mjs';
import { buildHelpText, parseCliFlags } from './commands.mjs';
import { ignoreExpectedCleanupError } from './expected-error.mjs';
import { runBatchCommand, runBrowserCommand } from './commands/browser.mjs';
import { runFlowCommand, runNotesCommand } from './commands/data.mjs';
import {
  runEnvCommand,
  runEventsCommand,
  runEvidenceCommand,
  runExtensionCommand,
  runGroupCommand,
  runShotCommand,
} from './commands/env.mjs';
import { runNetCommand } from './commands/net.mjs';
import { runPluginCommand } from './commands/plugin.mjs';
import {
  runCallCommand,
  runExecCommand,
  runMethodsCommand,
  runSkillFlag,
  runSkillsCommand,
  runSystemCommand,
} from './commands/system.mjs';
import { runTabCommand } from './commands/tab.mjs';
import { createRpcClient, MIN_COMPATIBLE_RPC_PROTOCOL, RPC_PROTOCOL_VERSION } from './rpc-client.mjs';

export function readCliVersion() {
  const candidates = [
    path.join(import.meta.dirname, '..', 'package.json'),
    ...(process.resourcesPath ? [path.join(process.resourcesPath, 'app.asar', 'package.json')] : []),
  ];
  for (const candidate of candidates) {
    try {
      const pkg = JSON.parse(readFileSync(candidate, 'utf8'));
      if (typeof pkg?.version === 'string' && pkg.version.trim()) return pkg.version.trim();
    } catch (err) {
      // 仅预期内 ENOENT 静默跳过下一个候选路径，权限/JSON 损坏等非预期错误留痕告警
      ignoreExpectedCleanupError(err, 'enoent', { context: 'cli:readCliVersion' });
    }
  }
  return 'unknown';
}

async function runVersionFlag({ asJson, rpc }) {
  const cliVersion = readCliVersion();
  const base = {
    cliVersion,
    rpcProtocolVersion: rpc.protocolVersion ?? RPC_PROTOCOL_VERSION,
    minCompatibleRpcProtocol: rpc.minCompatibleRpcProtocol ?? MIN_COMPATIBLE_RPC_PROTOCOL,
  };
  let info = base;
  if (typeof rpc.handshake === 'function') {
    const hs = await rpc.handshake();
    info = {
      ...base,
      ...(hs.appVersion ? { appVersion: hs.appVersion } : {}),
      ...(hs.serverProtocolVersion !== undefined ? { serverProtocolVersion: hs.serverProtocolVersion } : {}),
      ...(hs.connected ? { compatible: hs.compatible } : {}),
      ...(hs.reason ? { reason: hs.reason } : {}),
      ...(hs.remedy && hs.compatible === false ? { remedy: hs.remedy } : {}),
    };
  }
  if (asJson) {
    process.stdout.write(JSON.stringify(info, null, 2) + '\n');
  } else {
    const appPart = info.appVersion ? `, app=${info.appVersion}` : '';
    const serverPart = info.serverProtocolVersion !== undefined ? `, serverProtocol=${info.serverProtocolVersion}` : '';
    const compatPart = info.compatible === false ? ' [不兼容]' : '';
    process.stdout.write(
      `warren CLI ${info.cliVersion} (rpcProtocol=${info.rpcProtocolVersion}, minServer=${info.minCompatibleRpcProtocol}${appPart}${serverPart})${compatPart}\n`,
    );
  }
  return 0;
}

const MAX_STDIN_BYTES = 1024 * 1024;

async function defaultReadStdin() {
  if (process.stdin.isTTY) return '';
  const chunks = [];
  let total = 0;
  for await (const chunk of process.stdin) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > MAX_STDIN_BYTES) {
      throw Object.assign(new Error(`STDIN_TOO_LARGE: 标准输入超过 ${MAX_STDIN_BYTES} 字节上限`), {
        code: 'STDIN_TOO_LARGE',
      });
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks, total).toString('utf8');
}

const GROUP_HANDLERS = {
  skills: runSkillsCommand,
  methods: runMethodsCommand,
  notes: runNotesCommand,
  flow: runFlowCommand,
  batch: runBatchCommand,
  env: runEnvCommand,
  group: runGroupCommand,
  events: runEventsCommand,
  plugin: runPluginCommand,
  shot: runShotCommand,
  extension: runExtensionCommand,
  net: runNetCommand,
  call: runCallCommand,
  evidence: runEvidenceCommand,
  exec: runExecCommand,
  tab: runTabCommand,
  browser: runBrowserCommand,
  system: runSystemCommand,
};

export async function runCli(argv = process.argv.slice(2), deps = {}) {
  const { flags, rest: args } = parseCliFlags(argv);
  const callerLabel = deps.callerLabel ?? detectCallerLabel();
  const rpc = deps.rpc ?? createRpcClient({ callerLabel });
  const readStdin = deps.readStdin ?? defaultReadStdin;
  const asJson = Boolean(flags.json);
  const explicitTab = typeof flags.tab === 'string' && flags.tab.trim() ? flags.tab.trim() : undefined;
  let pinnedTabId = explicitTab;
  /** @param {string} method @param {Record<string, unknown>} [params] */
  const wrappedCall = async (method, params = {}) => {
    if (
      method.startsWith('browser.') &&
      params &&
      typeof params === 'object' &&
      params.tabId === undefined &&
      (pinnedTabId !== undefined || flags['pin-tab'])
    ) {
      if (pinnedTabId === undefined && flags['pin-tab'] && typeof params.id === 'string') {
        const tabs = await rpc.call('tab.list', {
          id: params.id,
          space: params.space === 'person' ? 'person' : 'agent',
        });
        const active = Array.isArray(tabs) ? tabs.find((t) => t.active) : undefined;
        if (active) pinnedTabId = active.shortRef || active.id;
      }
      if (pinnedTabId !== undefined) {
        return rpc.call(method, { ...params, tabId: pinnedTabId });
      }
    }
    return rpc.call(method, params);
  };
  const ctx = {
    args,
    flags,
    asJson,
    callerLabel,
    call: wrappedCall,
    withLease: rpc.withLease,
    acquire: rpc.acquire,
    handshake: rpc.handshake,
    cliVersion: readCliVersion(),
    protocolVersion: rpc.protocolVersion ?? RPC_PROTOCOL_VERSION,
    minCompatibleRpcProtocol: rpc.minCompatibleRpcProtocol ?? MIN_COMPATIBLE_RPC_PROTOCOL,
    startLeaseRenewer: rpc.startLeaseRenewer,
    defaultTimeoutMs: rpc.defaultTimeoutMs,
    readStdin,
  };

  if (flags.version || flags.v || args[0] === 'version') return runVersionFlag({ asJson, rpc });
  if (flags.skill) return runSkillFlag(ctx);
  const group = args[0];
  if (!group || group === 'help' || group === '-h' || group === '--help') {
    process.stdout.write(buildHelpText());
    return 0;
  }
  const handler = GROUP_HANDLERS[group];
  if (!handler) {
    console.error(`未知命令组: ${group}（\`warren help\` 看全部命令）`);
    return 1;
  }
  return handler(ctx);
}
