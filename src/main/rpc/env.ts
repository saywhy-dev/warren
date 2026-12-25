/**
 * 环境、扩展、标签与分组域 RPC 端点。
 */
import { redactEnvironmentProxy, stripProxyCredentials } from '../../shared/redact.ts';
import { MIN_COMPATIBLE_RPC_PROTOCOL, RPC_PROTOCOL_VERSION } from '../../shared/rpc-protocol.ts';
import {
  validateEnvironmentName,
  validateNavigationUrl,
  validateNewEnvironmentId,
  validateProxyUrl,
  validateStartUrl,
} from '../../shared/validation.ts';
import { actionTraceRing } from '../browser/ops/action-trace.ts';
import { sessionContextTracker } from '../browser/ops/context-tracker.ts';
import { actionLoopDetector } from '../browser/ops/loop-detector.ts';
import type { EnvironmentPatch } from '../domain/environment.ts';
import { runDoctor } from '../doctor.ts';
import { execStateStore } from '../env/exec-state.ts';
import type { DispatchDeps, RpcContext, RpcDomainTable } from './types.ts';
import { RpcError } from './types.ts';

function groupIdParam(ctx: RpcContext): string | undefined {
  return typeof ctx.params.groupId === 'string' && ctx.params.groupId.trim() ? ctx.params.groupId.trim() : undefined;
}

export const envRpcEndpoints: RpcDomainTable = {
  'env.list': {
    kind: 'read',
    summary: '列出全部浏览器环境',
    params: [],
    gate: 'read',
    handler: ({ deps }) => deps.manager.list().map(redactEnvironmentProxy),
  },
  'env.status': {
    kind: 'read',
    summary: '查看运行中核心状态、环境计数与 RPC 协议版本',
    params: [],
    gate: 'read',
    handler: ({ deps }) => {
      const envs = deps.manager.list();
      const running = envs.filter((env) => env.status === 'running').length;
      const dormant = envs.filter((env) => env.status === 'dormant').length;
      const appVersion = (deps as DispatchDeps & { appVersion?: string }).appVersion;
      return {
        ok: true,
        pid: process.pid,
        ...(appVersion ? { appVersion } : {}),
        rpcProtocolVersion: RPC_PROTOCOL_VERSION,
        serverProtocolVersion: RPC_PROTOCOL_VERSION,
        minCompatibleProtocol: MIN_COMPATIBLE_RPC_PROTOCOL,
        minCompatibleClientProtocol: MIN_COMPATIBLE_RPC_PROTOCOL,
        environments: {
          total: envs.length,
          running,
          dormant,
        },
      };
    },
  },
  'env.get': {
    kind: 'read',
    summary: '读取单个环境详情',
    params: ['id'],
    gate: 'read',
    handler: (ctx) => {
      const env = ctx.deps.manager.get(ctx.str('id'));
      return env ? redactEnvironmentProxy(env) : null;
    },
  },
  'env.create': {
    kind: 'change',
    summary: '创建新环境',
    params: ['id', 'name?', 'proxy?', 'startUrl?', 'headed?', 'groupId?', 'operationId?'],
    gate: 'none',
    handler: (ctx) => {
      const id = validateNewEnvironmentId(ctx.str('id'));
      const rawName = ctx.optStr('name');
      const rawProxy = ctx.params.proxy;
      const rawStartUrl = ctx.optStr('startUrl');
      const rawOperationId = ctx.optStr('operationId');
      return redactEnvironmentProxy(
        ctx.deps.manager.create({
          id,
          name: rawName === undefined ? undefined : validateEnvironmentName(rawName, { fallbackToId: true, id }),
          proxy: rawProxy === undefined ? undefined : (validateProxyUrl(rawProxy as string | null) ?? undefined),
          startUrl: rawStartUrl === undefined ? undefined : validateStartUrl(rawStartUrl),
          headed: typeof ctx.params.headed === 'boolean' ? ctx.params.headed : undefined,
          groupId: groupIdParam(ctx),
          operationId: rawOperationId?.trim() || undefined,
          // 走 RPC 的一定是 agent（CLI）。人那条路是 main.ts 的 IPC。
          createdBy: 'agent',
        }),
      );
    },
  },
  'env.remove': {
    kind: 'change',
    summary: '删除环境及其存储目录',
    params: ['id'],
    gate: 'none',
    handler: async (ctx) => {
      const id = ctx.str('id');
      await ctx.deps.manager.remove(id);
      sessionContextTracker.resetByPrefix(`${id}:`);
      actionLoopDetector.resetByPrefix(`${id}:`);
      execStateStore.clearEnv(id);
      actionTraceRing.clear(id);
      return { ok: true };
    },
  },
  'env.update': {
    kind: 'change',
    summary: '更新环境配置（name/proxy/trustedCa/startUrl/headed）',
    params: ['id', 'name?', 'proxy?', 'trustedCa?', 'startUrl?', 'headed?'],
    gate: 'none',
    handler: async (ctx) => {
      const { params } = ctx;
      const patch: EnvironmentPatch = {};
      /*
       * **故意不读 `params.approval`**：审批策略是信任决定，agent 能给自己放行的话这道门
       * 就等于不存在。只有界面那条 IPC（`main.ts` 的 `env:update`）能带这个字段。
       * 见 docs/APPROVAL-EMBED-MEMORY-PLAN.md §3.4 —— 别顺手把它加进来。
       */
      if (typeof params.name === 'string') patch.name = validateEnvironmentName(params.name);
      if (params.proxy !== undefined) patch.proxy = validateProxyUrl(params.proxy as string | null);
      if (params.trustedCa === null || params.trustedCa === 'none' || params.trustedCa === '') patch.trustedCa = null;
      else if (typeof params.trustedCa === 'string') patch.trustedCa = params.trustedCa;
      if (typeof params.startUrl === 'string') patch.startUrl = validateStartUrl(params.startUrl);
      if (typeof params.headed === 'boolean') patch.headed = params.headed;
      return redactEnvironmentProxy(await ctx.deps.manager.update(ctx.str('id'), patch));
    },
  },
  'env.start': {
    kind: 'change',
    summary: '启动环境',
    params: ['id'],
    gate: 'none',
    wake: true,
    handler: async (ctx) => redactEnvironmentProxy(await ctx.deps.manager.start(ctx.str('id'))),
  },
  'env.stop': {
    kind: 'change',
    summary: '停止环境',
    params: ['id'],
    gate: 'none',
    handler: (ctx) => {
      const id = ctx.str('id');
      ctx.deps.manager.stop(id);
      sessionContextTracker.resetByPrefix(`${id}:`);
      actionLoopDetector.resetByPrefix(`${id}:`);
      execStateStore.clearEnv(id);
      actionTraceRing.clear(id);
      return { ok: true };
    },
  },
  'env.hibernate': {
    kind: 'change',
    summary: '休眠单个环境或全部可安全回收的后台环境以释放渲染进程内存',
    params: ['id?', 'idle?', 'discardUnsaved?'],
    gate: 'none',
    handler: (ctx) => {
      if (ctx.params.idle === true) {
        const hibernated = ctx.deps.manager.hibernateBackground('cli-idle');
        return { ok: true, hibernated };
      }
      const id = ctx.str('id');
      const discardUnsaved = ctx.params.discardUnsaved === true;
      if (typeof ctx.deps.manager.hibernateWithGuard === 'function') {
        const res = ctx.deps.manager.hibernateWithGuard(id, 'manual', { discardUnsaved });
        if (!res.ok && res.blockedReason === 'unsaved-edits') {
          const count = res.dirtyTabCount ?? 1;
          throw new RpcError(
            'ENV_HAS_UNSAVED_EDITS',
            `环境 ${id} 存在 ${count} 个可能包含未保存编辑的标签，休眠会重新加载页面并丢失未提交内容`,
            {
              hint: `请确认是否放弃未保存编辑；若确认继续休眠，请追加 --discard-unsaved`,
              remedy: `warren env hibernate ${id} --discard-unsaved`,
              data: { dirtyTabCount: count },
            },
          );
        }
        return res;
      }
      return { ok: ctx.deps.manager.hibernate(id, 'manual') };
    },
  },
  'env.clearCache': {
    kind: 'change',
    summary: '清理指定环境或全部环境的 HTTP 磁盘缓存（保留 Cookie 与登录态）',
    params: ['id?'],
    gate: 'none',
    handler: (ctx) => {
      const id = ctx.optStr('id');
      return id ? ctx.deps.manager.clearCache(id) : ctx.deps.manager.clearAllCaches();
    },
  },
  'env.telemetryStats': {
    kind: 'read',
    summary: '查看指定环境的遥测条数、逻辑字节占用、配额上限与健康状态',
    params: ['id'],
    gate: 'read',
    handler: (ctx) => ctx.deps.manager.telemetryStats(ctx.str('id')),
  },
  'env.clearTelemetry': {
    kind: 'change',
    summary: '清空指定环境的全部 Console/Network 诊断日志（保留环境与登录态）',
    params: ['id'],
    gate: 'none',
    handler: (ctx) => ctx.deps.manager.clearEnvTelemetry(ctx.str('id')),
  },
  'env.wake': {
    kind: 'change',
    summary: '从休眠唤醒环境',
    params: ['id'],
    gate: 'none',
    handler: async (ctx) => {
      const id = ctx.str('id');
      const ok = ctx.deps.manager.wake(id);
      const syncMgr = ctx.deps.manager as { ensureNetworkSynced?: (envId: string) => Promise<void> };
      const status = ctx.deps.manager.get(id)?.status;
      if (typeof syncMgr.ensureNetworkSynced === 'function' && (ok || status === 'running' || status === 'starting')) {
        await syncMgr.ensureNetworkSynced(id);
      }
      return { ok };
    },
  },
  'env.select': {
    kind: 'change',
    summary: '在界面中选中指定环境',
    params: ['id'],
    gate: 'none',
    wake: true,
    handler: (ctx) => {
      ctx.deps.manager.select(ctx.str('id'));
      return { ok: true };
    },
  },
  'env.acquire': {
    kind: 'change',
    summary: '申请 Agent Space 控制权租约',
    params: ['id', 'label?', 'space?', 'leaseId?', 'waitForApproval?', 'approvalTimeoutMs?'],
    gate: 'none',
    wake: true,
    handler: (ctx) => {
      const id = ctx.str('id');
      const label = ctx.optStr('label');
      if (ctx.params.waitForApproval === true) {
        const approvalTimeoutMs = ctx.num('approvalTimeoutMs');
        return ctx.deps.manager.acquireWithApproval(id, label, ctx.space, ctx.leaseId, {
          waitForApproval: true,
          ...(approvalTimeoutMs !== undefined ? { approvalTimeoutMs } : {}),
        });
      }
      return ctx.deps.manager.acquire(id, 'agent', label, ctx.space, ctx.leaseId);
    },
  },
  'env.takeover': {
    kind: 'change',
    summary: '人工强接管 Agent Space',
    params: ['id', 'space?'],
    gate: 'none',
    wake: true,
    handler: (ctx) => ctx.deps.manager.takeover(ctx.str('id'), 'human', ctx.space),
  },
  'env.release': {
    kind: 'change',
    summary: '归还控制权（keepSession=true 时仅释放底层写锁，保持 Agent 托管蒙层常驻）',
    params: ['id', 'leaseId', 'keepSession?', 'sessionId?'],
    gate: 'none',
    handler: (ctx) => {
      const sessionId = ctx.optStr('sessionId');
      const result = ctx.deps.manager.release(ctx.str('id'), ctx.str('leaseId'), 'agent', {
        keepSession: typeof ctx.params.keepSession === 'boolean' ? ctx.params.keepSession : undefined,
        ...(sessionId ? { sessionId } : {}),
      });
      if (result && typeof result === 'object' && result.ignoredReason) {
        return { ok: false, ignoredReason: result.ignoredReason };
      }
      return { ok: true };
    },
  },
  'env.finish': {
    kind: 'change',
    summary: '显式结束 Agent Space 托管操作会话并撤除蒙层',
    params: ['id', 'sessionId?', 'leaseId?'],
    gate: 'none',
    handler: (ctx) => {
      const id = ctx.str('id');
      const sessionId = ctx.optStr('sessionId');
      const leaseId = ctx.optStr('leaseId');
      const result = ctx.deps.manager.finishAgentSession(id, 'agent', {
        ...(sessionId ? { sessionId } : {}),
        ...(leaseId ? { leaseId } : {}),
      });
      if (result?.ignoredReason === 'session-superseded') {
        return { ok: false, finished: false, ignoredReason: 'session-superseded' };
      }
      if (result?.ignoredReason === 'active-lease-conflict') {
        throw new RpcError(
          'ENV_BUSY',
          `环境 ${id} 正被另一活跃写锁占用，拒绝无会话标识的强关；请在桌面端核对或传入 --session=<sessionId> / --lease=<leaseId>`,
          {
            hint: `当前环境存在活跃 Agent 写锁，请勿盲目强关；可先运行 warren env list 查看或传入对应 --session / --lease。`,
            remedy: 'warren env list',
          },
        );
      }
      return { ok: true, ...result };
    },
  },
  'env.renew': {
    kind: 'change',
    summary: '续租当前控制权 leaseId',
    params: ['id', 'leaseId'],
    gate: 'none',
    wake: true,
    handler: (ctx) => ctx.deps.manager.renew(ctx.str('id'), ctx.str('leaseId')),
  },
  'env.egress': {
    kind: 'read',
    summary: '查看环境出口与实时页面摘要',
    params: ['id'],
    gate: 'read',
    wake: true,
    handler: async (ctx) => {
      const id = ctx.str('id');
      const controller = ctx.deps.manager.controllerFor(id, undefined, ctx.space);
      const snapshot = await controller.snapshot({ limit: 200 });
      const environment = ctx.deps.store.get(id);
      return {
        environmentId: id,
        proxy: environment?.proxy ? (stripProxyCredentials(environment.proxy) ?? null) : null,
        trustedCa: environment?.trustedCa ?? null,
        url: controller.currentUrl(),
        title: await controller.title(),
        nodes: snapshot.length,
      };
    },
  },
  'env.doctor': {
    kind: 'read',
    summary: '运行环境代理与端口预检',
    params: ['id', 'localPorts?'],
    gate: 'read',
    wake: true,
    handler: (ctx) => {
      const id = ctx.str('id');
      const localPorts = Array.isArray(ctx.params.localPorts)
        ? ctx.params.localPorts.filter((port): port is number => typeof port === 'number')
        : undefined;
      return runDoctor(ctx.deps.manager, id, { localPorts });
    },
  },
  'env.moveToGroup': {
    kind: 'change',
    summary: '移动环境到指定分组或移出分组',
    params: ['id', 'groupId?'],
    gate: 'none',
    handler: (ctx) => redactEnvironmentProxy(ctx.deps.manager.moveToGroup(ctx.str('id'), groupIdParam(ctx))),
  },
  'env.reorder': {
    kind: 'change',
    summary: '调整组内或未分组环境排序',
    params: ['ids', 'groupId?'],
    gate: 'none',
    handler: async (ctx) => {
      if (!Array.isArray(ctx.params.ids)) throw new RpcError('BAD_REQUEST', 'ids must be an array');
      await ctx.deps.manager.reorderEnvironments(groupIdParam(ctx), ctx.params.ids.map(String));
      return { ok: true };
    },
  },
  'extension.list': {
    kind: 'read',
    summary: '列出环境已加载扩展',
    params: ['id'],
    gate: 'read',
    wake: true,
    handler: (ctx) => ctx.deps.manager.extensionsOf(ctx.str('id')),
  },
  'extension.add': {
    kind: 'change',
    summary: '向环境安装未打包扩展',
    params: ['id', 'dir', 'name?'],
    gate: 'none',
    wake: true,
    handler: (ctx) => ctx.deps.manager.extensionAdd(ctx.str('id'), ctx.str('dir'), ctx.optStr('name')),
  },
  'extension.remove': {
    kind: 'change',
    summary: '移除环境已安装扩展',
    params: ['id', 'name'],
    gate: 'none',
    wake: true,
    handler: (ctx) => ctx.deps.manager.extensionRemove(ctx.str('id'), ctx.str('name')),
  },
  'tab.list': {
    kind: 'read',
    summary: '列出环境当前或指定 Space 标签',
    params: ['id', 'space?'],
    gate: 'read',
    wake: true,
    handler: (ctx) => ctx.deps.manager.tabsOf(ctx.str('id'), ctx.space),
  },
  'tab.new': {
    kind: 'change',
    summary: '新建标签页',
    params: ['id', 'url?', 'background?', 'leaseId?', 'space?'],
    gate: 'tab',
    wake: true,
    handler: (ctx) => {
      const rawUrl = ctx.optStr('url');
      const safeUrl = rawUrl !== undefined && rawUrl !== '' ? validateNavigationUrl(rawUrl) : rawUrl;
      return ctx.deps.manager.newTab(
        ctx.str('id'),
        safeUrl,
        {
          activate: ctx.params.background !== true,
          openedBy: ctx.space === 'agent' ? 'agent' : 'human',
        },
        ctx.space,
      );
    },
  },
  'tab.select': {
    kind: 'change',
    summary: '切换激活标签',
    params: ['id', 'ref', 'leaseId?', 'space?'],
    gate: 'tab',
    wake: true,
    handler: (ctx) => ctx.deps.manager.selectTab(ctx.str('id'), ctx.space, ctx.tabRef('ref')),
  },
  'tab.close': {
    kind: 'change',
    summary: '关闭指定标签（或通过 agentOnly=true 一键清理 Agent/Popup 打开的临时标签）',
    params: ['id', 'ref?', 'agentOnly?', 'leaseId?', 'space?'],
    gate: 'tab',
    wake: true,
    handler: (ctx) => {
      if (ctx.params.agentOnly === true) {
        const closed = ctx.deps.manager.closeAgentTabs?.(ctx.str('id'), ctx.space) ?? 0;
        return { ok: true, closed };
      }
      ctx.deps.manager.closeTab(ctx.str('id'), ctx.space, ctx.tabRef('ref'));
      return { ok: true };
    },
  },
  'tab.closeOthers': {
    kind: 'change',
    summary: '关闭指定标签之外的全部标签',
    params: ['id', 'ref', 'leaseId?', 'space?'],
    gate: 'tab',
    wake: true,
    handler: (ctx) => {
      ctx.deps.manager.closeTabs(ctx.str('id'), ctx.space, ctx.tabRef('ref'), 'others');
      return { ok: true };
    },
  },
  'tab.closeRight': {
    kind: 'change',
    summary: '关闭指定标签右侧的全部标签',
    params: ['id', 'ref', 'leaseId?', 'space?'],
    gate: 'tab',
    wake: true,
    handler: (ctx) => {
      ctx.deps.manager.closeTabs(ctx.str('id'), ctx.space, ctx.tabRef('ref'), 'right');
      return { ok: true };
    },
  },
  'tab.reorder': {
    kind: 'change',
    summary: '拖拽重排 Space 内标签顺序',
    params: ['id', 'from', 'to', 'leaseId?', 'space?'],
    gate: 'tab',
    wake: true,
    handler: (ctx) => ctx.deps.manager.reorderTab(ctx.str('id'), ctx.space, ctx.reqNum('from'), ctx.reqNum('to')),
  },
  'tab.mute': {
    kind: 'change',
    summary: '切换标签静音状态',
    params: ['id', 'ref', 'muted?', 'leaseId?', 'space?'],
    gate: 'tab',
    wake: true,
    handler: (ctx) => ctx.deps.manager.muteTab(ctx.str('id'), ctx.space, ctx.tabRef('ref'), ctx.params.muted !== false),
  },
  'tab.reopen': {
    kind: 'change',
    summary: '恢复最近关闭的标签',
    params: ['id', 'leaseId?', 'space?'],
    gate: 'tab',
    wake: true,
    handler: (ctx) => ctx.deps.manager.reopenTab(ctx.str('id'), ctx.space),
  },
  'group.list': {
    kind: 'read',
    summary: '列出所有环境分组',
    params: [],
    gate: 'read',
    handler: ({ deps }) => deps.manager.listGroups(),
  },
  'group.create': {
    kind: 'change',
    summary: '创建环境分组',
    params: ['name', 'id?'],
    gate: 'none',
    handler: (ctx) =>
      ctx.deps.manager.createGroup({
        id: typeof ctx.params.id === 'string' && ctx.params.id ? ctx.params.id : undefined,
        name: ctx.str('name'),
      }),
  },
  'group.rename': {
    kind: 'change',
    summary: '重命名环境分组',
    params: ['id', 'name'],
    gate: 'none',
    handler: (ctx) => ctx.deps.manager.renameGroup(ctx.str('id'), ctx.str('name')),
  },
  'group.remove': {
    kind: 'change',
    summary: '删除环境分组并将环境移出',
    params: ['id'],
    gate: 'none',
    handler: (ctx) => ctx.deps.manager.removeGroup(ctx.str('id')),
  },
  'group.collapse': {
    kind: 'change',
    summary: '折叠或展开环境分组',
    params: ['id', 'collapsed'],
    gate: 'none',
    handler: (ctx) => ctx.deps.manager.setGroupCollapsed(ctx.str('id'), Boolean(ctx.params.collapsed)),
  },
  'group.reorder': {
    kind: 'change',
    summary: '重排环境分组顺序',
    params: ['ids'],
    gate: 'none',
    handler: async (ctx) => {
      if (!Array.isArray(ctx.params.ids)) throw new RpcError('BAD_REQUEST', 'ids must be an array');
      await ctx.deps.manager.reorderGroups(ctx.params.ids.map(String));
      return { ok: true };
    },
  },
};
