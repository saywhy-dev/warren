/**
 * 更新检查周期常量与校验纯函数（最底层共享模块，零外部依赖）。
 *
 * 供 `src/main/domain/approval.ts` 与 `src/main/updates/compare.ts` 共同引用，
 * 确保 `src/main/domain/` 不反向依赖 `src/main/updates/`。
 */
import type { UpdateInterval } from './types/settings.ts';

export const UPDATE_INTERVALS_MS: Record<UpdateInterval, number> = {
  off: 0,
  '6h': 6 * 60 * 60 * 1000,
  '24h': 24 * 60 * 60 * 1000,
  '7d': 7 * 24 * 60 * 60 * 1000,
};

export const UPDATE_INTERVALS = Object.keys(UPDATE_INTERVALS_MS) as UpdateInterval[];

export function isUpdateInterval(value: unknown): value is UpdateInterval {
  return typeof value === 'string' && (UPDATE_INTERVALS as readonly string[]).includes(value);
}
