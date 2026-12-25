/**
 * Whistle 代理插件后端入口（`runtime: "host"`）。
 * 所有领域实现拆于 `lib/*.mjs`；命令与前端 RPC 共享同一份 `COMMANDS` 派发表，确保永不漂移。
 */
import { cleanupIsolatedAgentHomes } from './agent-api.mjs';
import { SCENARIOS } from './presets.mjs';
import { ensureBound } from './lib/ensure-bound.mjs';
import {
  bindEnvironment,
  forkInstance,
  listInstances,
  openBound,
  reconcileInstances,
  removeInstance,
  startInstance,
  stopInstance,
  unbindEnvironment,
} from './lib/instances.mjs';
import { cleanupLanGuardFiles, readStartingRecord, rememberWhistleRoot } from './lib/lan-guard.mjs';
import { patchTraffic, toSnippet } from './lib/patch-snippet.mjs';
import { redactAgentResult, redactFrameItem, redactStringSecrets } from './lib/redact.mjs';
import { ruleCompose } from './lib/rule-compose.mjs';
import {
  applyPreset,
  clearDnsCache,
  clearIntents,
  clearProfile,
  deletePreset,
  ensurePresetSchema,
  exportPreset,
  getPreset,
  getProfile,
  importPreset,
  injectFault,
  listPresets,
  mapLocal,
  previewPreset,
  quickMock,
  removeRule,
  ruleDiff,
  ruleTest,
  ruleValidate,
  savePreset,
  setRule,
  toggleRule,
  valueGet,
  valueList,
  valueRemove,
  valueRename,
  valueSet,
} from './lib/rules-presets.mjs';
import { RULE_NAME, fail, readInstances, requireInstance } from './lib/shared.mjs';
import {
  agent,
  agentStatus,
  captureLink,
  compose,
  doctor,
  exportData,
  replay,
  toCurl,
  traffic,
  trafficDetail,
  trafficSummary,
} from './lib/traffic.mjs';
import { clampAgentTrafficInput } from './lib/traffic-summary.mjs';
import {
  readFrames,
  readRule,
  resolveW2,
  rulesView,
  runW2,
  statusOf,
  whistleEnv,
  whistleRoot,
} from './lib/w2-client.mjs';
import { stopInstanceWithWatchdog, WATCHDOG_TOTAL_BUDGET_MS } from './lib/watchdog.mjs';

const withFallbackEnv = (ctx, input) => ({
  ...input,
  environmentId: (input && input.environmentId) || ctx.environmentId,
});

/** 仅 UI 通道允许关闭流量脱敏；Agent 通道强制脱敏以守住凭据与 Cookie 边界。 */
const sanitizeTrafficInput = (ctx, input) => {
  if (ctx?.caller === 'ui') return input;
  if (!input || typeof input !== 'object') return { includeSensitive: false };
  return { ...input, includeSensitive: false };
};

const managedStorages = new Set();
let activeHost = null;

const COMMANDS = {
  list: (host, _input, ctx) => listInstances(host, ctx),
  fork: async (host, input, ctx) => {
    const res = await forkInstance(host, input, ctx);
    if (res?.created?.storage) managedStorages.add(res.created.storage);
    return res;
  },
  start: async (host, input, ctx) => {
    const res = await startInstance(host, input, ctx);
    if (res?.started?.storage && !res.started.alreadyRunning) managedStorages.add(res.started.storage);
    return res;
  },
  stop: async (host, input, ctx) => {
    const res = await stopInstance(host, input, ctx);
    if (input?.storage) managedStorages.delete(String(input.storage).trim());
    return res;
  },
  remove: async (host, input, ctx) => {
    const res = await removeInstance(host, input, ctx);
    if (input?.storage) managedStorages.delete(String(input.storage).trim());
    return res;
  },
  bind: (host, input, ctx) =>
    bindEnvironment(host, { ...input, environmentId: input?.environmentId ?? ctx.environmentId }),
  ensureBound: (host, input, ctx) => ensureBound(host, input, ctx),
  unbind: (host, input, ctx) => unbindEnvironment(host, { environmentId: ctx.environmentId, ...input }),
  open: (host, input, ctx) => openBound(host, input?.environmentId ?? ctx.environmentId),
  rules: async (host, input, ctx) => {
    const safeInput = sanitizeTrafficInput(ctx, input);
    const view = await rulesView(host, safeInput);
    if (ctx?.caller === 'ui') return view;
    return {
      ...view,
      rules: Array.isArray(view.rules)
        ? view.rules.map((r) => ({ ...r, data: redactStringSecrets(r.data) }))
        : view.rules,
    };
  },
  ruleSet: (host, input, ctx) => setRule(host, input, ctx),
  ruleToggle: (host, input) => toggleRule(host, input),
  ruleRemove: (host, input) => removeRule(host, input),
  ruleCompose: (host, input, ctx) => ruleCompose(host, input, ctx),
  presetList: async (host) => ({ presets: await listPresets(host), scenarios: Object.values(SCENARIOS) }),
  presetGet: async (host, input, ctx) => {
    const res = await getPreset(host, input);
    return ctx?.caller === 'ui' ? res : redactAgentResult(res);
  },
  presetPreview: async (host, input, ctx) => {
    const res = await previewPreset(host, input);
    return ctx?.caller === 'ui' ? res : redactAgentResult(res);
  },
  presetApply: (host, input, ctx) => applyPreset(host, input, ctx),
  presetSave: (host, input) => savePreset(host, input),
  presetDelete: (host, input) => deletePreset(host, input),
  presetImport: (host, input) => importPreset(host, input),
  presetExport: async (host, input, ctx) => {
    const res = await exportPreset(host, input);
    return ctx?.caller === 'ui' ? res : redactAgentResult(res);
  },
  profileGet: (host, input) => getProfile(host, input),
  profileClear: (host, input) => clearProfile(host, input),
  ruleGet: async (host, input, ctx) => {
    const safeInput = sanitizeTrafficInput(ctx, input);
    const instance = await requireInstance(host, safeInput && safeInput.storage);
    const name = String((safeInput && safeInput.name) || RULE_NAME);
    const rule = await readRule(instance.port, name);
    if (!rule || ctx?.caller === 'ui') return { rule };
    return { rule: { ...rule, data: redactStringSecrets(rule.data) } };
  },
  ruleValidate: (host, input) => ruleValidate(host, input),
  ruleDiff: (host, input) => ruleDiff(host, input),
  ruleTest: (host, input) => ruleTest(host, input),
  clearDnsCache: (host, input) => clearDnsCache(host, input),
  valueList: (host, input, ctx) => valueList(host, sanitizeTrafficInput(ctx, input)),
  valueGet: (host, input, ctx) => valueGet(host, sanitizeTrafficInput(ctx, input)),
  valueSet: (host, input) => valueSet(host, input),
  valueRemove: (host, input) => valueRemove(host, input),
  valueRename: (host, input) => valueRename(host, input),
  quickMock: (host, input) => quickMock(host, input),
  injectFault: (host, input) => injectFault(host, input),
  mapLocal: (host, input, ctx) => mapLocal(host, input, ctx),
  patchTraffic: (host, input, ctx) => patchTraffic(host, input, ctx),
  clearIntents: (host, input) => clearIntents(host, input),
  traffic: (host, input, ctx) => traffic(host, clampAgentTrafficInput(sanitizeTrafficInput(ctx, input), ctx)),
  trafficSummary: (host, input, ctx) => trafficSummary(host, sanitizeTrafficInput(ctx, input), ctx),
  trafficDetail: (host, input, ctx) =>
    trafficDetail(host, clampAgentTrafficInput(sanitizeTrafficInput(ctx, input), ctx), ctx),
  compose: (host, input, ctx) => compose(host, sanitizeTrafficInput(ctx, input), ctx),
  replay: (host, input, ctx) => replay(host, sanitizeTrafficInput(ctx, input), ctx),
  toCurl: (host, input, ctx) => toCurl(host, sanitizeTrafficInput(ctx, input)),
  toSnippet: (host, input, ctx) => toSnippet(host, sanitizeTrafficInput(ctx, input), ctx),
  captureLink: (host, input, ctx) => captureLink(host, withFallbackEnv(ctx, sanitizeTrafficInput(ctx, input)), ctx),
  doctor: (host, input) => doctor(host, input),
  agent: (host, input, ctx) => agent(host, sanitizeTrafficInput(ctx, input), ctx),
  agentStatus: (host, input) => agentStatus(host, input),
  frames: async (host, input, ctx) => {
    const safeInput = sanitizeTrafficInput(ctx, input);
    const instance = await requireInstance(host, safeInput && safeInput.storage);
    if (!(await statusOf(instance.port))) fail('WHISTLE_INSTANCE_DOWN', `实例 ${instance.storage} 没在跑`);
    const raw = await readFrames(instance.port, safeInput);
    const allowSensitive = ctx?.caller === 'ui' && safeInput?.includeSensitive === true;
    const data = allowSensitive ? raw : redactFrameItem(raw);
    return {
      storage: instance.storage,
      port: instance.port,
      ...data,
    };
  },
  export: (host, input, ctx) => exportData(host, sanitizeTrafficInput(ctx, input), ctx),
};

/** @type {AbortController | null} */
let reconcileController = null;

/** @type {Record<string, any> & { activate: (ctx: any) => Promise<void>; dispose: (ctx?: any) => Promise<void>; rpc: Record<string, any> }} */
const plugin = {
  async activate(ctx) {
    activeHost = ctx.host;
    await ensurePresetSchema(ctx.host);
    const instances = await readInstances(ctx.host);
    const settings = (await ctx.host.settings?.get?.()) || {};
    rememberWhistleRoot(whistleRoot(settings));
    // 端口探活、LAN 回环回收与多选规则补开下沉为后台异步对账，不阻塞 activate() 就绪与首次 RPC
    reconcileController?.abort();
    reconcileController = new AbortController();
    void reconcileInstances(ctx.host, {
      instances,
      signal: reconcileController.signal,
    }).catch((err) => {
      console.warn('[whistle] background reconcileInstances failed:', err);
    });
    if (typeof ctx.host.settings?.onChange === 'function') {
      ctx.host.settings.onChange(() => {
        void reconcileInstances(ctx.host).catch((err) => {
          console.warn('[whistle] settings.onChange reconcile failed:', err);
        });
      });
    }
    await ctx.host.log.info(`whistle 插件已就绪，登记了 ${instances.length} 个实例`);
  },
  async dispose(ctx) {
    reconcileController?.abort();
    reconcileController = null;
    const reason = ctx?.reason;
    // 热重载或插件升级时保留正在运行的 Whistle 代理实例，避免正在调试的环境连接中断
    if (reason === 'reload' || reason === 'update') {
      managedStorages.clear();
      activeHost = null;
      return;
    }
    const host = ctx?.host ?? activeHost;
    if (host) {
      const disposeDeadline = Date.now() + 1150;
      const storageSet = new Set(managedStorages);
      managedStorages.clear();
      /** @type {Array<{ storage: string, port: number, pid?: number }>} */
      let registered = [];
      let settings = {};
      let rootDir = '';
      try {
        settings = (await host.settings?.get?.()) || {};
        rootDir = whistleRoot(settings);
        rememberWhistleRoot(rootDir);
        registered = await readInstances(host);
        const probeNeeded = [];
        for (const inst of registered) {
          if (storageSet.has(inst.storage)) continue;
          if (typeof inst.pid === 'number' && Number.isInteger(inst.pid) && inst.pid > 1) {
            storageSet.add(inst.storage);
            continue;
          }
          if (readStartingRecord(rootDir, inst.storage, inst.port)) {
            storageSet.add(inst.storage);
            continue;
          }
          probeNeeded.push(inst);
        }
        if (probeNeeded.length > 0 && disposeDeadline - Date.now() > 850) {
          const probeTimeout = Math.min(120, Math.max(30, disposeDeadline - Date.now() - 800));
          const checks = await Promise.all(
            probeNeeded.map(async (inst) => {
              const status = /** @type {{ storage?: string } | null} */ (
                await statusOf(inst.port, {
                  timeoutMs: probeTimeout,
                  settings,
                  storageHint: inst.storage,
                  whistleRootDir: rootDir,
                }).catch((err) => {
                  console.warn(`[whistle] dispose statusOf(${inst.port}) failed:`, err);
                  return null;
                })
              );
              return status && status.storage === inst.storage ? inst.storage : null;
            }),
          );
          for (const storage of checks) {
            if (storage) storageSet.add(storage);
          }
        }
      } catch (err) {
        console.warn('[whistle] dispose readInstances failed:', err);
      }
      if (storageSet.size > 0) {
        try {
          const w2 = await resolveW2(host);
          const env = await whistleEnv(host);
          rootDir = rootDir || whistleRoot(settings);
          rememberWhistleRoot(rootDir);
          const byStorage = new Map(registered.map((item) => [item.storage, item]));
          // 全局单一截止时间，严格并发 <=1150ms Watchdog（预锁 PID 树 + SIGTERM + SIGKILL 至 ESRCH）
          await Promise.allSettled(
            [...storageSet].map(async (storage) => {
              const inst = byStorage.get(storage) ?? { storage, port: 0 };
              const remainingBudget = Math.max(200, disposeDeadline - Date.now());
              await stopInstanceWithWatchdog({
                instance: inst,
                whistleRootDir: rootDir,
                runStop: (budgetMs) => runW2(w2, ['stop', '-S', storage], env, budgetMs),
                probeAlive:
                  inst.port > 0
                    ? async () => {
                        const probeBudget = Math.min(100, Math.max(25, disposeDeadline - Date.now() - 20));
                        if (probeBudget <= 25) return false;
                        return Boolean(
                          await statusOf(inst.port, {
                            timeoutMs: probeBudget,
                            settings,
                            storageHint: storage,
                            whistleRootDir: rootDir,
                          }),
                        );
                      }
                    : undefined,
                totalBudgetMs: Math.min(WATCHDOG_TOTAL_BUDGET_MS, remainingBudget),
              });
              cleanupLanGuardFiles(rootDir, storage);
            }),
          );
        } catch (err) {
          console.warn('[whistle] dispose stop instances failed:', err);
        }
      }
    }
    cleanupIsolatedAgentHomes();
    activeHost = null;
  },
  rpc: {},
};

for (const [name, handler] of Object.entries(COMMANDS)) {
  plugin[name] = (ctx) => handler(ctx.host, ctx.input, ctx);
  plugin.rpc[name] = (input, ctx) => handler(ctx.host, input, ctx);
}

export default plugin;
