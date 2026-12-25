import type { AgentControlState, ControlOwner, ControlSummary, SettingsEnvOverride } from '@shared/types';
import type { StatusDotTone } from '@/components/ui/status-dot';

/** 休眠恢复边界的统一诚实说明文案。 */
export const HONEST_HIBERNATE_SUMMARY =
  '保留登录状态与标签网址；唤醒时页面会重新加载，未提交的表单内容与页面临时状态可能丢失。';

/** 控制权归属的中文展示。渲染层专用，不跨进程。 */
export const ownerLabel: Record<ControlOwner, string> = {
  none: '空闲',
  agent: 'AI 操作中',
  human: '人工接管中',
};

/** 细分 Agent 控制态的中文展示（F18 单源映射）。 */
export const controlStateLabels: Record<AgentControlState, string> = {
  'awaiting-approval': '等待批准',
  acting: '操作中',
  'locked-standby': '已锁定待命',
  'waiting-next-step': '等待下一步',
  'inactive-warning': '长时间无活动',
  'human-takeover': '人工接管中',
  idle: '空闲',
};

export function controlStateLabel(state: AgentControlState): string {
  return controlStateLabels[state];
}

/** 格式化无新活动经过的时长。 */
export function formatInactiveDuration(ms?: number): string {
  if (ms === undefined || !Number.isFinite(ms) || ms < 1000) return '刚刚';
  if (ms < 60_000) return `${Math.floor(ms / 1000)} 秒前`;
  if (ms < 3_600_000) return `${Math.floor(ms / 60_000)} 分钟前`;
  return `${Math.floor(ms / 3_600_000)} 小时前`;
}

/** 人工接管或托管状态下，说明 Agent 后续恢复写入的前置条件。 */
export function formatAgentRecoverHint(canAgentRecover: ControlSummary['canAgentRecover']): string {
  if (canAgentRecover === 'blocked-by-takeover') {
    return '已人工接管；Agent 无法继续写入，需交还或重新批准后才可继续';
  }
  if (canAgentRecover === 'needs-approval') {
    return 'Agent 后续恢复操作前需重新获得你的批准';
  }
  return '当前为自动允许策略，Agent 下次请求将自动恢复控制';
}

/** 环境运行状态的中文展示。 */
export const statusLabel: Record<string, string> = {
  stopped: '已停止',
  starting: '启动中',
  running: '运行中',
  dormant: '休眠中',
  error: '异常',
};

/** 环境状态 → 状态点色调。领域词到展示词的映射只放这里，UI 组件不认识 Environment。 */
export function statusTone(status: string): StatusDotTone {
  if (status === 'error') return 'error';
  if (status === 'running') return 'success';
  if (status === 'dormant') return 'warning';
  if (status === 'starting') return 'warning';
  return 'idle';
}

function formatDurationMs(ms: number): string {
  if (ms === 0) return '0 ms';
  if (ms > 0 && ms % 60_000 === 0) return `${ms / 60_000} 分钟`;
  if (ms > 0 && ms % 1000 === 0) return `${ms / 1000} 秒（${ms} ms）`;
  return `${ms} ms`;
}

/** 格式化单条配置项（含用户存储值）的中文展示。 */
export function formatSettingValue(setting: SettingsEnvOverride['setting'], value: number | undefined): string {
  if (setting === 'maxRunning') {
    const resolved = value ?? 8;
    return resolved === 0 ? '不限制' : `${resolved} 个环境`;
  }
  if (setting === 'idleHibernateMinutes') {
    const resolved = value ?? 10;
    return resolved === 0 ? '关闭自动休眠' : `${resolved} 分钟`;
  }
  const resolved = value ?? 60_000;
  return formatDurationMs(resolved);
}

/** 格式化环境变量覆盖的实际生效值，保留非整分钟毫秒精度。 */
export function formatEnvOverrideEffective(override: SettingsEnvOverride): string {
  if (override.setting === 'idleHibernateMinutes') {
    if (override.effectiveMs !== undefined) {
      return override.effectiveMs === 0 ? '关闭自动休眠' : formatDurationMs(override.effectiveMs);
    }
    return override.effectiveValue === 0 ? '关闭自动休眠' : `${override.effectiveValue} 分钟`;
  }
  if (override.setting === 'leaseTtlMs') {
    const ms = override.effectiveMs ?? override.effectiveValue;
    return formatDurationMs(ms);
  }
  return override.effectiveValue === 0 ? '不限制' : `${override.effectiveValue} 个环境`;
}

/** 格式化环境变量覆盖的简短摘要文本（如折叠标题预览）。 */
export function formatEnvOverrideShort(override: SettingsEnvOverride): string {
  if (override.setting === 'idleHibernateMinutes') {
    if (override.effectiveMs !== undefined && override.effectiveMs > 0 && override.effectiveMs % 60_000 !== 0) {
      return formatDurationMs(override.effectiveMs);
    }
    if (override.effectiveValue === 0 || override.effectiveMs === 0) return '关闭';
    return `${override.effectiveValue}m`;
  }
  return String(override.effectiveValue);
}

const IPC_WRAPPER_RE = /^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/i;
const INTERNAL_CODE_PREFIX_RE =
  /^(?:ENV_BUSY|ENV_NOT_RUNNING|ENV_NOT_LEASED|ENV_EXISTS|ENV_NOT_FOUND|GROUP_NOT_FOUND|GROUP_EXISTS|TARGET_CHANGED|CONTROL_REVOKED|CAPACITY_BLOCKED|ENV_HAS_UNSAVED_EDITS|BAD_REQUEST|TAB_NOT_FOUND|TAB_GONE|TAB_SLEEPING|TAB_NOT_ACTIVE|OVERLAY_FORM_INVALID|TIMEOUT|EACCES|ENOENT):\s*/i;
const CLI_HINT_RE = /[（(][^）)]*warren\s+[^）)]*[）)]/gi;
const CJK_RE = /[\u4e00-\u9fff]/;

/**
 * 将主进程/IPC/RPC 抛出的原始错误收敛为面向用户的友好中文提示：
 * 剥离 Electron IPC 包装头、内部错误码前缀与 CLI 命令提示。
 */
export function formatUiError(error: unknown, fallback = '操作未能完成，请稍后重试'): string {
  const raw = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  const withoutIpc = raw.replace(IPC_WRAPPER_RE, '').trim();
  const stripped = withoutIpc.replace(INTERNAL_CODE_PREFIX_RE, '').replace(CLI_HINT_RE, '').trim();

  if (/^CAPACITY_BLOCKED\b/i.test(withoutIpc)) {
    return stripped && CJK_RE.test(stripped)
      ? stripped
      : '并发运行环境已达上限，且当前运行环境均受保护（已固定、持权或存在未保存编辑），请先释放、取消固定或关闭部分环境后再试';
  }
  if (/^ENV_HAS_UNSAVED_EDITS\b/i.test(withoutIpc)) {
    return stripped && CJK_RE.test(stripped)
      ? stripped
      : '该环境存在未提交的页面编辑，休眠后页面重新加载可能丢失草稿；请确认放弃未保存内容或将该环境设为固定';
  }
  if (!stripped) return fallback;
  if (/^unauthorized sender$/i.test(stripped)) return '当前窗口无权执行此操作';
  if (/^environment\s+.+\s+is not running$/i.test(stripped)) return '该环境尚未启动，请先启动后再操作';
  if (/^environment\s+.+\s+already exists$/i.test(stripped)) return '环境标识已存在，请更换其他名称或标识';
  if (/^environment\s+.+\s+not found$/i.test(stripped)) return '未找到对应环境，可能已被删除';
  if (/^unknown environment\b/i.test(stripped)) return '未找到对应环境，可能已被删除';
  if (/^unknown group\b/i.test(stripped)) return '所选分组不存在或已被删除，请重新选择';
  if (/^tab not found/i.test(stripped)) return '目标标签页已关闭或不存在';
  return stripped;
}
