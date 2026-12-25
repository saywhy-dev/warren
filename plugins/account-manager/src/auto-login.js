/**
 * 多步登录编排原语 `autoLogin`。
 *
 * 设计铁律：
 * - 每一步重新探测 `detectFields` 并锁定当步 `pageKey`；
 * - 每次 `fill()` 独立生成 `unrestrictedBatchId` 并绑定当步 `pageKey`（含最新 `documentVersion`），
 *   严守 OD-2 逐文档独立审批铁律（绝不跨文档复用旧审批票据）；
 * - 遇 `hasCaptcha`、非登录表单（`signup` / `change-password`）、第 2+ 步跨源重定向、
 *   缺少 TOTP 或提交后页面未推进（防死循环锁账号）立即安全停机并返回结构化状态。
 */
import { accountError, evaluateDomainPolicy, idOf, isHttpDowngradeForPolicy } from './domain-policy.js';
import { canonicalOriginOf } from './host-parser.js';
import {
  detectFields,
  fill,
  frAssertAgentNoCrossOriginOverride,
  matchAccounts,
  resolveSpaceOption,
} from './fill-runner.js';
import { trustedCallerOf } from './projection.js';
import { loadEquivalentDomains, rowOf, toAccount } from './store.js';
import { doesUrlSatisfyMatchMode } from './uri-match.js';

function alClampInt(value, fallback, min, max) {
  if (value === undefined || value === null || value === '') return fallback;
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.round(num)));
}

function alFingerprintOf(detected) {
  const step = (detected && detected.step) || 'none';
  const origin = canonicalOriginOf((detected && detected.url) || '');
  const docVer =
    detected && detected.pageKey && detected.pageKey.documentVersion !== undefined
      ? String(detected.pageKey.documentVersion)
      : '';
  return `${step}|${origin}|${docVer}`;
}

function alSleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function alPollDetect(ctx, environmentId, space, waitMs, pollIntervalMs, isReady) {
  const deadline = Date.now() + waitMs;
  let latest = await detectFields(ctx, { environmentId, space });
  while (!isReady(latest) && Date.now() < deadline) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await alSleep(Math.min(pollIntervalMs, remaining));
    latest = await detectFields(ctx, { environmentId, space });
  }
  return latest;
}

function alIsUrlAllowedForAccount(account, policy, rawUrl, equivalentGroups) {
  if (!rawUrl) return true;
  if (policy.domainRestriction !== 'restricted') return true;
  const effectiveMode = account.matchMode || 'auto';
  if (isHttpDowngradeForPolicy(rawUrl, policy, equivalentGroups)) return false;
  if (effectiveMode === 'never') {
    if (policy.allowedOrigins.length > 0) {
      const targetOrigin = canonicalOriginOf(rawUrl);
      return Boolean(targetOrigin && policy.allowedOrigins.includes(targetOrigin));
    }
    if (policy.hostAllowedDomains.length > 0) {
      return doesUrlSatisfyMatchMode(account, rawUrl, 'host', equivalentGroups);
    }
    return true;
  }
  return doesUrlSatisfyMatchMode(account, rawUrl, effectiveMode, equivalentGroups);
}

async function alSelectTargetAccount(ctx, input, environmentId, space) {
  const host = ctx.host;
  if (input && input.id !== undefined) {
    const targetId = idOf(input);
    const row = await rowOf(host, targetId);
    return { targetId, account: toAccount(row), policy: evaluateDomainPolicy(row) };
  }

  const matchRes = await matchAccounts(ctx, { environmentId, space, limit: 20 });
  const eligible = matchRes.matches.filter(
    (m) =>
      m.score > 0 &&
      m.account.domainRestriction === 'restricted' &&
      !m.protocolDowngrade &&
      m.account.matchMode !== 'never',
  );
  if (!eligible.length) {
    const hasDowngrade = matchRes.matches.some((m) => m.protocolDowngrade);
    throw accountError(
      'ACCOUNT_NO_MATCH',
      hasDowngrade
        ? `当前 HTTP 明文页面（${matchRes.host || matchRes.url || environmentId}）存在仅绑定 HTTPS 的账号，已阻断降级自动登录`
        : `当前页面（${matchRes.host || matchRes.url || environmentId}）没有匹配的受限账号`,
    );
  }
  const top = eligible[0];
  const pickBest = Boolean(input && input.pickBest === true);
  if (!pickBest && eligible.length > 1) {
    const competing = eligible.filter((m) => m.score >= Math.max(60, top.score - 30));
    if (competing.length > 1) {
      const desc = competing
        .slice(0, 5)
        .map((m) => `id=${m.account.id}(${m.account.name}, ${m.account.usernameHint || '-'})`)
        .join(', ');
      throw accountError('ACCOUNT_AMBIGUOUS', `当前页面匹配到多个候选账号，请指定 id 或传 pickBest=true：${desc}`, {
        candidates: competing.map((m) => ({
          id: m.account.id,
          name: m.account.name,
          usernameHint: m.account.usernameHint,
          score: m.score,
        })),
      });
    }
  }
  const row = await rowOf(host, top.account.id);
  return { targetId: top.account.id, account: toAccount(row), policy: evaluateDomainPolicy(row) };
}

function alCheckPreStepStop({
  detected,
  stepIndex,
  account,
  policy,
  equivalentGroups,
  targetId,
  stepsExecuted,
  history,
}) {
  if (stepIndex >= 2 && detected.url && !alIsUrlAllowedForAccount(account, policy, detected.url, equivalentGroups)) {
    return {
      ok: true,
      completed: false,
      pausedReason: 'cross-origin-redirect',
      currentOrigin: canonicalOriginOf(detected.url) || detected.url,
      id: targetId,
      stepsExecuted,
      history,
    };
  }
  if (detected.formKind === 'signup' || detected.formKind === 'change-password') {
    throw accountError(
      'ACCOUNT_FORM_NOT_LOGIN',
      `当前页面为「${detected.formKind === 'signup' ? '注册' : '修改密码'}」表单，已阻断自动登录`,
    );
  }
  if (detected.hasCaptcha === true) {
    return {
      ok: true,
      completed: false,
      pausedReason: 'captcha',
      hasCaptcha: true,
      ...(detected.captchaKind ? { captchaKind: detected.captchaKind } : {}),
      id: targetId,
      stepsExecuted,
      history,
    };
  }
  if (detected.step === 'totp-only' && !account.totpSecret) {
    return {
      ok: true,
      completed: false,
      pausedReason: account.manualVerificationHint ? 'manual-verification' : 'totp-missing',
      ...(account.manualVerificationHint ? { manualVerificationHint: account.manualVerificationHint } : {}),
      id: targetId,
      stepsExecuted,
      history,
    };
  }
  return null;
}

function alHasTransitioned(prevDetected, nextDetected) {
  if (!nextDetected) return false;
  if (nextDetected.hasCaptcha === true) return true;
  if (nextDetected.step !== prevDetected.step) return true;
  const prevOrigin = canonicalOriginOf(prevDetected.url || '');
  const nextOrigin = canonicalOriginOf(nextDetected.url || '');
  if (prevOrigin && nextOrigin && prevOrigin !== nextOrigin) return true;
  if (prevDetected.url && nextDetected.url && prevDetected.url !== nextDetected.url) return true;
  const prevDocVer = prevDetected.pageKey && prevDetected.pageKey.documentVersion;
  const nextDocVer = nextDetected.pageKey && nextDetected.pageKey.documentVersion;
  if (prevDocVer !== undefined && nextDocVer !== undefined && prevDocVer !== nextDocVer) return true;
  return false;
}

function alMakeHistoryEntry(stepIndex, detected, fillResult) {
  return {
    stepIndex,
    step: detected.step,
    origin: canonicalOriginOf(detected.url || ''),
    ...(detected.pageKey && detected.pageKey.documentVersion !== undefined
      ? { documentVersion: detected.pageKey.documentVersion }
      : {}),
    filled: Array.isArray(fillResult.filled) ? fillResult.filled : [],
    submitted: Boolean(fillResult.submitted),
  };
}

function alCaptchaPauseResult(source, targetId, stepsExecuted, history) {
  return {
    ok: true,
    completed: false,
    pausedReason: 'captcha',
    hasCaptcha: true,
    ...(source.captchaKind ? { captchaKind: source.captchaKind } : {}),
    id: targetId,
    stepsExecuted,
    history,
  };
}

function alCheckPostFillResult(fillResult, targetId, stepsExecuted, history) {
  if (fillResult.hasCaptcha === true) {
    return alCaptchaPauseResult(fillResult, targetId, stepsExecuted, history);
  }
  if (!fillResult.submitted) {
    return {
      ok: true,
      completed: false,
      pausedReason: 'no-submit-button',
      id: targetId,
      stepsExecuted,
      history,
    };
  }
  return null;
}

function alCheckPostTransition({
  detected,
  nextDetected,
  account,
  policy,
  equivalentGroups,
  passwordSubmitted,
  targetId,
  stepsExecuted,
  history,
}) {
  if (!alHasTransitioned(detected, nextDetected)) {
    return { ok: true, completed: false, pausedReason: 'no-transition', id: targetId, stepsExecuted, history };
  }
  if (nextDetected.hasCaptcha === true) {
    return alCaptchaPauseResult(nextDetected, targetId, stepsExecuted, history);
  }
  if (nextDetected.url && !alIsUrlAllowedForAccount(account, policy, nextDetected.url, equivalentGroups)) {
    return {
      ok: true,
      completed: false,
      pausedReason: 'cross-origin-redirect',
      currentOrigin: canonicalOriginOf(nextDetected.url) || nextDetected.url,
      id: targetId,
      stepsExecuted,
      history,
    };
  }
  if (passwordSubmitted && (nextDetected.step === 'password-only' || nextDetected.step === 'single')) {
    return { ok: true, completed: false, pausedReason: 'password-rejected', id: targetId, stepsExecuted, history };
  }
  if (nextDetected.step === 'none') {
    return {
      ok: true,
      completed: true,
      pausedReason: null,
      id: targetId,
      stepsExecuted,
      history,
      ...(nextDetected.url ? { finalUrl: nextDetected.url } : {}),
    };
  }
  return null;
}

function alCheckDuplicateSubmission({
  detected,
  passwordSubmitted,
  usernameOnlySubmittedOrigins,
  lastSubmittedFingerprint,
  targetId,
  stepsExecuted,
  history,
}) {
  if (passwordSubmitted && (detected.step === 'password-only' || detected.step === 'single')) {
    return {
      stop: { ok: true, completed: false, pausedReason: 'password-rejected', id: targetId, stepsExecuted, history },
    };
  }
  const stepOrigin = canonicalOriginOf(detected.url || '');
  if (detected.step === 'username-only' && stepOrigin && usernameOnlySubmittedOrigins.has(stepOrigin)) {
    return {
      stop: { ok: true, completed: false, pausedReason: 'no-transition', id: targetId, stepsExecuted, history },
    };
  }
  const fingerprint = alFingerprintOf(detected);
  if (lastSubmittedFingerprint && fingerprint === lastSubmittedFingerprint) {
    return {
      stop: { ok: true, completed: false, pausedReason: 'no-transition', id: targetId, stepsExecuted, history },
    };
  }
  return { stop: null, stepOrigin, fingerprint };
}

function alWaitAndPollNextStep(ctx, { environmentId, space, waitMs, pollIntervalMs, detected }) {
  return alPollDetect(ctx, environmentId, space, waitMs, pollIntervalMs, (d) => alHasTransitioned(detected, d)).then(
    async (nextDetected) => {
      // SPA 懒渲染防误判：若提交后刚切换 URL 但新表单尚未挂载（step === 'none'），短等确认是否出现下一步或验证码
      if (
        nextDetected &&
        nextDetected.step === 'none' &&
        !nextDetected.hasCaptcha &&
        alHasTransitioned(detected, nextDetected)
      ) {
        const settleWaitMs = Math.min(waitMs, Math.max(pollIntervalMs, 400));
        return alPollDetect(ctx, environmentId, space, settleWaitMs, pollIntervalMs, (d) =>
          Boolean(d && (d.step !== 'none' || d.hasCaptcha === true)),
        );
      }
      return nextDetected;
    },
  );
}

export async function autoLogin(ctx, input) {
  frAssertAgentNoCrossOriginOverride(trustedCallerOf(ctx), input);
  const environmentId = String((input && input.environmentId) || ctx.environmentId || '').trim();
  if (!environmentId) {
    throw accountError('ACCOUNT_NO_ENVIRONMENT', 'autoLogin 需要 environmentId');
  }
  const space = resolveSpaceOption(ctx, input);
  const maxSteps = alClampInt(input && input.maxSteps, 3, 1, 5);
  const waitMs = alClampInt(input && input.waitMs, 4000, 500, 15000);
  const pollIntervalMs = alClampInt(input && input.pollIntervalMs, 250, 50, 1000);

  const { targetId, account, policy } = await alSelectTargetAccount(ctx, input, environmentId, space);
  if (policy.domainRestriction === 'invalid') {
    throw accountError('ACCOUNT_INVALID_DOMAIN', '该账号域名配置无效，已阻断自动登录');
  }
  const equivalentGroups = await loadEquivalentDomains(ctx.host);

  const history = [];
  let stepsExecuted = 0;
  let lastSubmittedFingerprint = '';
  let passwordSubmitted = false;
  const usernameOnlySubmittedOrigins = new Set();
  let cachedDetected = null;

  for (let stepIndex = 1; stepIndex <= maxSteps; stepIndex += 1) {
    const detected =
      cachedDetected ||
      (await alPollDetect(ctx, environmentId, space, waitMs, pollIntervalMs, (d) =>
        Boolean(d && (d.step !== 'none' || d.hasCaptcha === true)),
      ));
    cachedDetected = null;

    const preStop = alCheckPreStepStop({
      detected,
      stepIndex,
      account,
      policy,
      equivalentGroups,
      targetId,
      stepsExecuted,
      history,
    });
    if (preStop) return preStop;

    if (!detected || detected.step === 'none') {
      return {
        ok: true,
        completed: stepIndex > 1,
        pausedReason: stepIndex > 1 ? null : 'no-fields',
        id: targetId,
        stepsExecuted,
        history,
        ...(detected && detected.url ? { finalUrl: detected.url } : {}),
      };
    }

    const dupCheck = alCheckDuplicateSubmission({
      detected,
      passwordSubmitted,
      usernameOnlySubmittedOrigins,
      lastSubmittedFingerprint,
      targetId,
      stepsExecuted,
      history,
    });
    if (dupCheck.stop) return dupCheck.stop;
    const { stepOrigin, fingerprint } = dupCheck;

    // 每步独立调用 fill：每次生成新 unrestrictedBatchId 并绑定当步 pageKey（含最新 documentVersion），严守 OD-2
    const fillResult = await fill(ctx, {
      id: targetId,
      environmentId,
      ...(space ? { space } : {}),
      ...(detected.pageKey ? { expectedKey: detected.pageKey } : {}),
      submit: true,
      autoDetect: true,
      ...(input && input.waitFreshTotp !== undefined ? { waitFreshTotp: Boolean(input.waitFreshTotp) } : {}),
    });

    const filledList = Array.isArray(fillResult.filled) ? fillResult.filled : [];
    if (filledList.includes('password') && fillResult.submitted) {
      passwordSubmitted = true;
    }
    if (detected.step === 'username-only' && fillResult.submitted && stepOrigin) {
      usernameOnlySubmittedOrigins.add(stepOrigin);
    }

    stepsExecuted += 1;
    history.push(alMakeHistoryEntry(stepIndex, detected, fillResult));
    lastSubmittedFingerprint = fingerprint;

    const postFillStop = alCheckPostFillResult(fillResult, targetId, stepsExecuted, history);
    if (postFillStop) return postFillStop;

    const nextDetected = await alWaitAndPollNextStep(ctx, {
      environmentId,
      space,
      waitMs,
      pollIntervalMs,
      detected,
    });

    const postTransitionStop = alCheckPostTransition({
      detected,
      nextDetected,
      account,
      policy,
      equivalentGroups,
      passwordSubmitted,
      targetId,
      stepsExecuted,
      history,
    });
    if (postTransitionStop) return postTransitionStop;

    cachedDetected = nextDetected;
  }

  return { ok: true, completed: false, pausedReason: 'max-steps', id: targetId, stepsExecuted, history };
}
