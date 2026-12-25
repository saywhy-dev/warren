import type { LeaseDenial } from '../domain/environment.ts';
import type { ControlOwner, SpaceId } from '../../shared/types.ts';

export interface LeaseHandle {
  environmentId: string;
  space: SpaceId;
  owner: ControlOwner;
  label?: string;
  leaseId: string;
  expiresAt: number;
  /** 仅 `owner === 'agent'` 时附带所属托管会话代际 ID。 */
  sessionId?: string;
}

export interface FinishSessionResult {
  finished: boolean;
  ignoredReason?: 'session-superseded' | 'active-lease-conflict';
}

export interface ReleaseLeaseResult {
  released: boolean;
  ignoredReason?: 'session-superseded';
}

export interface LeaseErrorTarget {
  environmentId: string;
  space: SpaceId;
  owner: ControlOwner;
  label?: string;
  leaseId: string;
  expiresAt: number;
}

function remainingLeaseSeconds(expiresAt: number, now: number): number {
  return Math.max(1, Math.ceil((expiresAt - now) / 1000));
}

export function buildActiveSessionBusyError(
  id: string,
  holderLabel: string,
  context: 'assertHumanAgentWritable',
): Error {
  return Object.assign(new Error(`Agent Space ${id} 正处于活跃托管会话（标签：${holderLabel}）`), {
    code: 'ENV_BUSY',
    details: {
      hint: `当前环境仍有活跃的 Agent 托管会话（标签：${holderLabel}）。如确认要结束托管，请调用 warren env finish ${id} 或在桌面端点击结束/接管，切勿盲目抢锁。`,
      remedy: `warren env list`,
      data: { holderOwner: 'agent', holderLabel, sessionActive: true, context },
    },
  });
}

export function buildActiveLeaseBusyError(
  id: string,
  lease: LeaseErrorTarget,
  now: number,
  context: 'acquire' | 'assertHumanAgentWritable',
  options: { persistentTakeover?: boolean } = {},
): Error {
  const remainingSec = remainingLeaseSeconds(lease.expiresAt, now);
  if (lease.owner === 'human') {
    const holderLabel = lease.label || 'human';
    if (options.persistentTakeover) {
      return Object.assign(new Error(`环境 ${id} 正处于人工接管中（标签：${holderLabel}，等待人工交还）`), {
        code: 'ENV_BUSY',
        reason: 'user_takeover',
        details: {
          hint: `当前环境已由人工接管（标签：${holderLabel}）。请停止写入并等待用户在桌面端交还控制权，切勿强抢。`,
          remedy: 'warren env list',
          data: { holderOwner: 'human', holderLabel, persistentTakeover: true, context },
        },
      });
    }
    return Object.assign(new Error(`环境 ${id} 正处于人工接管中（标签：${holderLabel}，剩余 ${remainingSec}s）`), {
      code: 'ENV_BUSY',
      reason: 'user_takeover',
      details: {
        hint: `当前环境已由人工接管（标签：${holderLabel}，剩余 ${remainingSec}s）。请停止写入并等待用户在桌面端交还控制权，切勿强抢。`,
        remedy: 'warren env list',
        data: { holderOwner: 'human', holderLabel, remainingSec, context },
      },
    });
  }
  const holderLabel = lease.label || 'agent';
  return Object.assign(
    new Error(`环境 ${id} 当前由显式或并发租约持有（标签：${holderLabel}，剩余 ${remainingSec}s）`),
    {
      code: 'ENV_BUSY',
      details: {
        hint: `当前环境由显式租约持有（标签：${holderLabel}，剩余 ${remainingSec}s）：若正是你刚才 acquire 的锁，请传入 --lease=<leaseId> 或先 warren env release ${id} --lease=<leaseId>；若是其他 Agent 正在操作，请等待或在桌面端核对，切勿强抢。`,
        remedy: 'warren env list',
        data: { holderOwner: lease.owner, holderLabel, remainingSec, context },
      },
    },
  );
}

/** 将 `diagnoseLease` 的拒绝原因富化为带可执行 `hint`/`remedy`/`data` 的错误对象。 */
export function buildLeaseDenialError(
  denial: LeaseDenial,
  id: string,
  lease: LeaseErrorTarget | undefined,
  now: number,
  context: 'assertWritable' | 'renew',
): Error {
  const remainingSec = lease ? remainingLeaseSeconds(lease.expiresAt, now) : undefined;
  const ttlNote = remainingSec ? `，剩余 ${remainingSec}s` : '';

  switch (denial.reason) {
    case 'expired': {
      const expiredIso = new Date(denial.expiredAt ?? now).toISOString();
      return Object.assign(new Error(`环境 ${id} 所持 --lease 已于 ${expiredIso} 过期`), {
        code: denial.code,
        reason: denial.reason,
        ...(denial.expiredAt === undefined ? {} : { expiredAt: denial.expiredAt }),
        details: {
          hint: `所持 --lease 已过期（${expiredIso}）。请重新执行 warren env acquire ${id} 获取新租约并更新 --lease，或改用单命令自动租约模式（省略 --lease）。`,
          remedy: `warren env acquire ${id}`,
          data: { expiredAt: denial.expiredAt, context },
        },
      });
    }
    case 'user_takeover': {
      const holderLabel = lease?.label || 'human';
      return Object.assign(new Error(`环境 ${id} 的控制权已被人工接管（标签：${holderLabel}${ttlNote}）`), {
        code: denial.code,
        reason: denial.reason,
        details: {
          hint: `当前环境已由人工接管（标签：${holderLabel}${ttlNote}）。请停止写入并等待用户在桌面端交还控制权，切勿强抢。`,
          remedy: 'warren env list',
          data: { holderOwner: 'human', holderLabel, ...(remainingSec ? { remainingSec } : {}), context },
        },
      });
    }
    case 'superseded': {
      const holderLabel = lease?.label || 'agent';
      return Object.assign(new Error(`环境 ${id} 当前由显式或并发租约持有（标签：${holderLabel}${ttlNote}）`), {
        code: denial.code,
        reason: denial.reason,
        details: {
          hint: `当前环境由显式租约持有（标签：${holderLabel}${ttlNote}）：若正是你刚才 acquire 的锁，请传入 --lease=<leaseId> 或先 warren env release ${id} --lease=<leaseId>；若是其他 Agent 正在操作，请等待或在桌面端核对，切勿强抢。`,
          remedy: 'warren env list',
          data: {
            holderOwner: lease?.owner ?? 'agent',
            holderLabel,
            ...(remainingSec ? { remainingSec } : {}),
            context,
          },
        },
      });
    }
    case 'wrong_space':
      return Object.assign(new Error(denial.message), {
        code: denial.code,
        reason: denial.reason,
        details: {
          hint: 'Person Space 不需要 lease，只有 Agent Space 的写操作需要有效租约。',
          remedy: 'warren env list',
          data: { context },
        },
      });
    default:
      return Object.assign(new Error(`环境 ${id} 当前没有活跃租约`), {
        code: denial.code,
        reason: denial.reason,
        details: {
          hint: `写操作需要有效的 Agent Space 租约：单条命令可省略 --lease（自动取锁），多步独占请先 warren env acquire ${id} --json 并透传 --lease=<leaseId>。`,
          remedy: `warren env acquire ${id}`,
          data: { context },
        },
      });
  }
}
