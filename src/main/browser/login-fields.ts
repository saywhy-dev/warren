/**
 * 隔离世界智能登录表单探测引擎（编排层，无 Electron 依赖）。
 *
 * - 扫描脚本、分级蜜罐、Captcha 6 类探测与 Closed Shadow DOM 兜底见 `login-fields-scan.ts`；
 * - 评分、SPA `formKind`、二合一按钮降权与分段 OTP 聚类见 `login-fields-scoring.ts`。
 */
import type { DetectedLoginFieldsResult } from '../../shared/types.ts';
import type { PageContext } from './ctx.ts';
import { inspectAuthoritativeFrame } from './frame-security.ts';
import {
  buildLoginFieldScanScript,
  detectCaptchaFromChildUrls,
  mergeCaptchaInfo,
  scanClosedShadowControls,
} from './login-fields-scan.ts';
import {
  classifyLoginStep,
  selectLoginFields,
  type DetectedCaptchaInfo,
  type RawScannedControl,
} from './login-fields-scoring.ts';

export {
  buildLoginFieldScanScript,
  classifyLoginStep,
  detectCaptchaFromChildUrls,
  selectLoginFields,
  type RawScannedControl,
};

interface SessionScanResult {
  controls: RawScannedControl[];
  captcha: DetectedCaptchaInfo;
  frameId?: string;
  frameOrigin?: string;
  frameUrl?: string;
  isSandboxed: boolean;
}

async function scanSession(
  ctx: PageContext,
  sessionId: string | undefined,
  preferredFrameId: string | undefined,
  inCrossOriginFrame: boolean,
  fallbackUrl?: string,
  fallbackOrigin?: string,
  fallbackSandboxed = false,
): Promise<SessionScanResult> {
  try {
    const auth = await inspectAuthoritativeFrame(ctx, sessionId, preferredFrameId);
    const targetFrameId = auth?.frameId ?? preferredFrameId;
    if (!targetFrameId) {
      return { controls: [], captcha: { hasCaptcha: false }, isSandboxed: fallbackSandboxed };
    }
    const frameOrigin = auth?.securityOrigin || fallbackOrigin;
    const frameUrl = auth?.url || fallbackUrl;
    const isSandboxed = Boolean(auth?.isSandboxed || fallbackSandboxed);

    const world = await ctx.sendOn<{ executionContextId?: number }>(sessionId, 'Page.createIsolatedWorld', {
      frameId: targetFrameId,
      worldName: 'warren-login-detect',
    });
    if (typeof world?.executionContextId !== 'number') {
      return {
        controls: [],
        captcha: { hasCaptcha: false },
        frameId: targetFrameId,
        frameOrigin,
        frameUrl,
        isSandboxed,
      };
    }
    const evalRes = await ctx.sendOn<{
      result?: {
        value?:
          | RawScannedControl[]
          | { controls?: RawScannedControl[]; captcha?: DetectedCaptchaInfo; isSandboxed?: boolean };
      };
    }>(sessionId, 'Runtime.evaluate', {
      contextId: world.executionContextId,
      expression: buildLoginFieldScanScript(),
      returnByValue: true,
    });
    const rawVal = evalRes?.result?.value;
    // 兼容旧式单测 mock 直接返回 RawScannedControl[] 与新式 { controls, captcha, isSandboxed }
    const list = Array.isArray(rawVal) ? rawVal : Array.isArray(rawVal?.controls) ? rawVal.controls : [];
    const captcha: DetectedCaptchaInfo = Array.isArray(rawVal)
      ? { hasCaptcha: false }
      : (rawVal?.captcha ?? { hasCaptcha: false });
    const scriptSandboxed = !Array.isArray(rawVal) && Boolean(rawVal?.isSandboxed);
    const effectiveSandboxed = isSandboxed || scriptSandboxed;

    return {
      controls: list.map((item) => ({
        ...item,
        frameId: targetFrameId,
        ...(frameOrigin ? { frameOrigin } : {}),
        ...(frameUrl ? { frameUrl } : {}),
        inCrossOriginFrame,
        ...(effectiveSandboxed || item.isSandboxed ? { isSandboxed: true } : {}),
      })),
      captcha,
      frameId: targetFrameId,
      frameOrigin,
      frameUrl,
      isSandboxed: effectiveSandboxed,
    };
  } catch {
    return { controls: [], captcha: { hasCaptcha: false }, isSandboxed: fallbackSandboxed };
  }
}

/** 扫描当前页面（主文档 + open Shadow DOM + 同源/跨源 iframe + Closed Shadow 兜底）并识别登录表单字段与 Captcha。 */
export async function detectLoginFields(ctx: PageContext): Promise<DetectedLoginFieldsResult> {
  const url = ctx.wc.getURL();
  const children = ctx.childSessions();
  const mainScan = await scanSession(ctx, undefined, undefined, false, url);
  const childScans = await Promise.all(
    children.map((child) =>
      scanSession(
        ctx,
        child.sessionId,
        child.frameId,
        true,
        child.url,
        child.securityOrigin,
        Boolean(child.isSandboxed),
      ),
    ),
  );

  let captcha: DetectedCaptchaInfo = mergeCaptchaInfo(
    mainScan.captcha,
    detectCaptchaFromChildUrls(children.map((c) => c.url)),
  );
  for (const scan of childScans) {
    captcha = mergeCaptchaInfo(captcha, scan.captcha);
  }

  let merged = [...mainScan.controls, ...childScans.flatMap((s) => s.controls)];
  let result = selectLoginFields(url, merged, captcha);

  // A-09：常规扫描未命中任何字段时，启用 Closed Shadow DOM 探测兜底
  if (result.step === 'none') {
    const mainClosed = await scanClosedShadowControls(
      ctx,
      undefined,
      mainScan.frameId,
      mainScan.frameOrigin,
      mainScan.frameUrl ?? url,
      false,
      mainScan.isSandboxed,
    );
    const childClosed = await Promise.all(
      children.map((child, idx) =>
        scanClosedShadowControls(
          ctx,
          child.sessionId,
          childScans[idx]?.frameId ?? child.frameId,
          childScans[idx]?.frameOrigin ?? child.securityOrigin,
          childScans[idx]?.frameUrl ?? child.url,
          true,
          Boolean(childScans[idx]?.isSandboxed ?? child.isSandboxed),
        ),
      ),
    );
    const closedAll = [...mainClosed, ...childClosed.flat()];
    if (closedAll.length > 0) {
      merged = [...merged, ...closedAll];
      result = selectLoginFields(url, merged, captcha);
    }
  }

  return result;
}
