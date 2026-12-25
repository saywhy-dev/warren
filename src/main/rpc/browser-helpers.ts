/**
 * 浏览器域 RPC 共用纯辅助与动作轨迹/增量回执包装器（不含端点定义）。
 */
import { runWithActionDelta } from '../browser/ops/action-delta.ts';
import { actionTraceRing } from '../browser/ops/action-trace.ts';
import { sessionContextTracker } from '../browser/ops/context-tracker.ts';
import { actionLoopDetector } from '../browser/ops/loop-detector.ts';
import type { RpcContext } from './types.ts';

export function asArgsRecord(raw: unknown): Record<string, unknown> {
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
}

export function scopeKeyOf(ctx: RpcContext, id: string): string {
  return `${id}:${ctx.space}:${ctx.tab ?? 'active'}`;
}

function targetKeyOf(params: Record<string, unknown>): string {
  if (typeof params.target === 'string') return params.target;
  if (typeof params.url === 'string') return params.url;
  if (typeof params.key === 'string') return params.key;
  if (typeof params.chord === 'string') return params.chord;
  if (params.target && typeof params.target === 'object') {
    try {
      return JSON.stringify(params.target);
    } catch (err) {
      console.warn('[browser.rpc] targetKeyOf 序列化目标失败:', err);
      return 'target';
    }
  }
  return '';
}

function lastNetworkIdOf(ctx: RpcContext, id: string): number {
  const list = typeof ctx.deps.manager.networkEntries === 'function' ? ctx.deps.manager.networkEntries(id) : [];
  if (!Array.isArray(list) || list.length === 0) return 0;
  const last = list[list.length - 1];
  return typeof last?.id === 'number' ? last.id : 0;
}

/**
 * 为单步写动作统一挂接：
 * 1. 自动动作轨迹录制（供 `flow steps` / 零模板 `flow save` 使用，严格不记密码/isSecret）；
 * 2. 当 `includeDelta: true` 时采集统一 `ActionDelta` 回执、首访上下文与死循环探测。
 */
export async function withOptionalDelta<T>(
  ctx: RpcContext,
  fn: () => Promise<T> | T,
  actionName?: string,
): Promise<unknown> {
  const id = ctx.optStr('id');
  const action = actionName ?? ctx.method.replace(/^browser\./, '');
  const targetKey = targetKeyOf(ctx.params);
  const netBeforeId = id ? lastNetworkIdOf(ctx, id) : 0;
  const controller = id ? ctx.controller(id) : undefined;
  const urlBefore = controller ? controller.currentUrl() : '';

  const recordTrace = () => {
    if (!id || !controller) return;
    const rawValue = typeof ctx.params.value === 'string' ? ctx.params.value : undefined;
    const isSecret = Boolean(ctx.params.isSecret);
    actionTraceRing.record(id, {
      action,
      ...(targetKey ? { target: targetKey } : {}),
      ...(rawValue !== undefined ? { value: rawValue } : {}),
      isSecret,
      urlBefore,
      urlAfter: controller.currentUrl(),
      netBeforeId,
      netAfterId: lastNetworkIdOf(ctx, id),
    });
  };

  if (ctx.params.includeDelta !== true || !id || !controller) {
    const res = await fn();
    recordTrace();
    return res;
  }

  const scopeKey = scopeKeyOf(ctx, id);
  const res = await runWithActionDelta(
    {
      client: controller,
      scopeKey,
      networkEntries: () => ctx.deps.manager.networkEntries(id),
      networkEntriesSince:
        typeof ctx.deps.manager.networkEntriesSince === 'function'
          ? (afterId) => ctx.deps.manager.networkEntriesSince(id, afterId)
          : undefined,
      resolveContextHints: (url) => {
        const siteNotes = ctx.deps.store.matchSiteNotesForUrl?.(url) ?? [];
        const savedFlows = ctx.deps.store.matchSavedFlowsForUrl?.(url) ?? [];
        if (siteNotes.length === 0 && savedFlows.length === 0) return undefined;
        const consumed = sessionContextTracker.consumeHints(scopeKey, url, { siteNotes, savedFlows });
        return { siteNotes: consumed.siteNotes, savedFlows: consumed.savedFlows };
      },
      recordLoopProbe: (probe) =>
        actionLoopDetector.record(scopeKey, {
          action,
          targetKey,
          ...probe,
        }),
      includeText: ctx.params.includeText !== false,
    },
    async () => fn(),
  );
  recordTrace();
  return res;
}
