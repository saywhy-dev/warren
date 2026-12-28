/**
 * 账号管理插件入口注册适配层。
 *
 * 仅负责清单命令/RPC 派发、最小参数形态校验、透传主进程注入的可信上下文与激活迁移；
 * 严禁从请求 JSON 中读取或覆盖 `ctx.caller`。
 */
import { autoLogin } from './auto-login.js';
import { accountError, isPlainObject } from './domain-policy.js';
import { generatePassword } from './matching.js';
import { trustedCallerOf } from './projection.js';
import { migrateAccountsDb } from './store.js';
import { autoFill, detectFields, fill, matchAccounts } from './fill-runner.js';
import {
  create,
  exportAccounts,
  get,
  getMatchSettings,
  importAccounts,
  listAccounts,
  purge,
  remove,
  restore,
  reveal,
  saveSelectors,
  setEquivalentDomains,
  togglePin,
  totpCode,
  trash,
  update,
} from './app-service.js';

function normalizeInput(rawInput) {
  if (rawInput === undefined || rawInput === null) return {};
  if (!isPlainObject(rawInput)) {
    throw accountError('ACCOUNT_FIELD_INVALID', '请求参数必须是对象');
  }
  return rawInput;
}

function buildTrustedContext(ctx) {
  return {
    host: ctx && ctx.host,
    environmentId: ctx && ctx.environmentId,
    caller: trustedCallerOf(ctx),
    accessMode: ctx && ctx.accessMode === 'full-access' ? 'full-access' : 'standard',
  };
}

/** 统一派发表：CLI 命令与 RPC 共用处理实现（仅 get/reveal/totpCode 为纯 RPC 入口）。 */
const ACCOUNT_OPERATIONS = {
  list: { fn: (input, ctx) => listAccounts(ctx, input), cli: true, rpc: true },
  get: { fn: (input, ctx) => get(ctx, input), cli: false, rpc: true },
  create: { fn: (input, ctx) => create(ctx, input), cli: true, rpc: true },
  update: { fn: (input, ctx) => update(ctx, input), cli: true, rpc: true },
  remove: { fn: (input, ctx) => remove(ctx, input), cli: true, rpc: true },
  trash: { fn: (input, ctx) => trash(ctx, input), cli: true, rpc: true },
  restore: { fn: (input, ctx) => restore(ctx, input), cli: true, rpc: true },
  purge: { fn: (input, ctx) => purge(ctx, input), cli: true, rpc: true },
  match: { fn: (input, ctx) => matchAccounts(ctx, input), cli: true, rpc: true },
  detectFields: { fn: (input, ctx) => detectFields(ctx, input), cli: true, rpc: true },
  fill: { fn: (input, ctx) => fill(ctx, input), cli: true, rpc: true },
  autoFill: { fn: (input, ctx) => autoFill(ctx, input), cli: true, rpc: true },
  autoLogin: { fn: (input, ctx) => autoLogin(ctx, input), cli: true, rpc: true },
  getMatchSettings: { fn: (_input, ctx) => getMatchSettings(ctx), cli: true, rpc: true },
  setEquivalentDomains: { fn: (input, ctx) => setEquivalentDomains(ctx, input), cli: true, rpc: true },
  togglePin: { fn: (input, ctx) => togglePin(ctx, input), cli: true, rpc: true },
  saveSelectors: { fn: (input, ctx) => saveSelectors(ctx, input), cli: true, rpc: true },
  generatePassword: { fn: (input) => generatePassword(input), cli: true, rpc: true },
  importAccounts: { fn: (input, ctx) => importAccounts(ctx, input), cli: true, rpc: true },
  reveal: { fn: (input, ctx) => reveal(ctx, input), cli: false, rpc: true },
  totpCode: { fn: (input, ctx) => totpCode(ctx, input), cli: false, rpc: true },
  export: { fn: (input, ctx) => exportAccounts(ctx, input), cli: true, rpc: true },
};

const plugin = {
  async activate(ctx) {
    await migrateAccountsDb(ctx.host.storage);
    await ctx.host.log.info('账号库已就绪（明文存储）');
  },
  rpc: {},
};

for (const [name, spec] of Object.entries(ACCOUNT_OPERATIONS)) {
  if (spec.cli) plugin[name] = (ctx) => spec.fn(normalizeInput(ctx && ctx.input), buildTrustedContext(ctx));
  if (spec.rpc) plugin.rpc[name] = (input, ctx) => spec.fn(normalizeInput(input), buildTrustedContext(ctx));
}

export default plugin;
