import type { ControlOwner } from '@shared/types';
import type { StatusDotTone } from '@/components/ui/status-dot';

/** 控制权归属的中文展示。渲染层专用，不跨进程。 */
export const ownerLabel: Record<ControlOwner, string> = {
  none: '空闲',
  agent: 'AI 操作中',
  human: '人工接管中',
};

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

const IPC_WRAPPER_RE = /^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/i;
const INTERNAL_CODE_PREFIX_RE =
  /^(?:ENV_BUSY|ENV_NOT_RUNNING|ENV_NOT_LEASED|ENV_EXISTS|ENV_NOT_FOUND|GROUP_NOT_FOUND|GROUP_EXISTS|TARGET_CHANGED|CONTROL_REVOKED|BAD_REQUEST|TAB_NOT_FOUND|TAB_GONE|TAB_SLEEPING|TAB_NOT_ACTIVE|OVERLAY_FORM_INVALID|TIMEOUT|EACCES|ENOENT):\s*/i;
const CLI_HINT_RE = /[（(][^）)]*warren\s+[^）)]*[）)]/gi;

/**
 * 将主进程/IPC/RPC 抛出的原始错误收敛为面向用户的友好中文提示：
 * 剥离 Electron IPC 包装头、内部错误码前缀与 CLI 命令提示。
 */
export function formatUiError(error: unknown, fallback = '操作未能完成，请稍后重试'): string {
  const raw = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  const stripped = raw.replace(IPC_WRAPPER_RE, '').replace(INTERNAL_CODE_PREFIX_RE, '').replace(CLI_HINT_RE, '').trim();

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
