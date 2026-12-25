/**
 * 「把秘密填进页面字段」的共用实现。
 *
 * 两条路都要用：`vault.fill`（RPC，人/agent 从 Vault 取值）和
 * 插件的 `browser.fillSecret`（账号插件按 id 取自己的明文再填）。
 *
 * 为什么要共用：这一段真正容易错的地方不是 `controller.fill`，而是前面的四道准备
 * （临时挂到窗口最底层 → 校验在屏 → 校验是激活标签 → CDP 焦点仿真）和 finally 的摘除。
 * 抄两份必然漂移，症状又是最难查的那种——命令成功、页面没反应。
 *
 * 值只在这一层流动：不回传、不打日志、不进事件。
 */
import { asTargetInput } from './parse-params.ts';
import { hostAllowed } from './policy.ts';
import type { BrowserController } from './controller.ts';
import type { EnvironmentManager } from '../environments';
import type { SpaceId, TabRef } from '../../shared/types';

export interface SecretFillContext {
  manager: EnvironmentManager;
  environmentId: string;
  space: SpaceId;
  controller: BrowserController;
  /** 目标标签；不传就是该 Space 当前激活标签 */
  tab?: TabRef;
}

export interface SecretFillOptions {
  /** 域名名单（抄 Browser Use secret_bindings）：不在名单的 origin 拒绝填充 */
  allowedDomains?: string[];
  /** 是否要求必须提供非空域名名单；由调用方按需开启（Agent-first 下不再按 caller 强制） */
  requireDomains?: boolean;
  /** 期望的完整 origin（防校验后到真正输入之间跨源跳转 TOCTOU） */
  expectedOrigin?: string;
  /** 期望的页面 URL（按 origin 核验来源未发生跨源跳变） */
  expectedUrl?: string;
  /** 可选目标代际校验回调（PB1：同源跨代导航后阻断填充，抛 TARGET_CHANGED）。 */
  assertTarget?: () => void;
  /** 名单外的域或 TOCTOU 来源漂移；调用方用它记事件（谁被拒、拒在哪） */
  onDenied?: (host: string) => void;
}

function parseUrlSafely(raw: string): URL | null {
  try {
    return new URL(raw);
  } catch {
    return null;
  }
}

function parseExpectedOrigin(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const parsed = parseUrlSafely(trimmed);
  if (!parsed || parsed.origin === 'null') return null;
  return parsed.origin;
}

function denySecretFill(onDenied: SecretFillOptions['onDenied'], host: string, message: string): never {
  onDenied?.(host);
  throw Object.assign(new Error(message), { code: 'PATH_DENIED' });
}

/** 域名名单与来源一致性校验。单独导出，让调用方能在真正准备输入之前就拒掉。 */
export function assertSecretDomain(context: SecretFillContext, options: SecretFillOptions = {}): void {
  const current = parseUrlSafely(context.controller.currentUrl());
  const host = current?.hostname ?? '';
  const currentOrigin = current?.origin ?? '';

  if (options.expectedOrigin !== undefined) {
    const requiredOrigin = parseExpectedOrigin(options.expectedOrigin);
    if (!requiredOrigin || !currentOrigin || currentOrigin !== requiredOrigin) {
      denySecretFill(
        options.onDenied,
        host,
        `页面来源已变化或期望来源非法（TOCTOU 拦截），已中止向 ${host || '当前页面'} 填充凭据`,
      );
    }
  }

  if (options.expectedUrl !== undefined) {
    const requiredOrigin = parseExpectedOrigin(options.expectedUrl);
    if (!requiredOrigin || !currentOrigin || currentOrigin !== requiredOrigin) {
      denySecretFill(
        options.onDenied,
        host,
        `页面地址来源已变化或期望地址非法（TOCTOU 拦截），已中止向 ${host || '当前页面'} 填充凭据`,
      );
    }
  }

  const domains = options.allowedDomains;
  if (!domains || domains.length === 0) {
    if (options.requireDomains) {
      denySecretFill(options.onDenied, host, 'Agent 通道凭据填充必须配置非空允许域名（allowedDomains）');
    }
    return;
  }
  if (hostAllowed(host, domains)) return;
  denySecretFill(options.onDenied, host, `不允许把凭据填到 ${host || '当前页面'}`);
}

/**
 * 填充一次。调用方负责 `assertWritable`（拿 lease 是调用方的事，这一层只碰页面）。
 * 在入口、进入输入上下文后（定位/弹窗处理前）、以及真正派发 fill 前多次核验当前页面来源，
 * 阻断校验与执行间隙发生跨源跳转导致的 TOCTOU 掉包。
 */
export async function fillSecretInto(
  context: SecretFillContext,
  target: unknown,
  value: string,
  options: SecretFillOptions = {},
): Promise<void> {
  options.assertTarget?.();
  assertSecretDomain(context, options);
  const initialParsed = parseUrlSafely(context.controller.currentUrl());
  const pinnedOptions: SecretFillOptions =
    options.expectedOrigin === undefined && initialParsed && initialParsed.origin !== 'null'
      ? { ...options, expectedOrigin: initialParsed.origin }
      : options;

  const { manager, environmentId, space, controller, tab } = context;
  const resolvedTarget = asTargetInput(target);
  await manager.withInputContext(environmentId, space, tab, async () => {
    options.assertTarget?.();
    assertSecretDomain(context, pinnedOptions);
    await controller.handleAutoDialogIfNeeded?.();
    controller.assertNoDialog?.();
    options.assertTarget?.();
    assertSecretDomain(context, pinnedOptions);
    await controller.fill(resolvedTarget, value, { isSecret: true });
    if (
      typeof (manager as { markTabEdited?: (id: string, space: SpaceId, ref?: TabRef) => boolean }).markTabEdited ===
      'function'
    ) {
      (manager as { markTabEdited: (id: string, space: SpaceId, ref?: TabRef) => boolean }).markTabEdited(
        environmentId,
        space,
        tab,
      );
    }
  });
}
