/**
 * 登录字段评分、SPA `formKind`、二合一按钮降权与分段 OTP 聚类（纯函数，无 Electron 依赖）。
 */
import type {
  CaptchaKind,
  DetectedLoginField,
  DetectedLoginFieldsResult,
  LoginFieldKind,
  LoginFormKind,
  LoginStepKind,
  TargetInput,
} from '../../shared/types.ts';

export interface RawScannedControl {
  tag: string;
  type: string;
  role: string;
  autocomplete: string;
  name: string;
  id: string;
  placeholder: string;
  ariaLabel: string;
  labelText: string;
  text: string;
  inputMode: string;
  maxLength: number;
  formKey: string;
  formContextText?: string;
  selector: string;
  inShadow: boolean;
  inSameOriginFrame: boolean;
  frameId?: string;
  frameOrigin?: string;
  frameUrl?: string;
  inCrossOriginFrame?: boolean;
  isSandboxed?: boolean;
  readOnlyAntiAutofill?: boolean;
  backendNodeId?: number;
  rect: { x: number; y: number; width: number; height: number };
  order: number;
}

export interface DetectedCaptchaInfo {
  hasCaptcha: boolean;
  captchaKind?: CaptchaKind;
}

const PASSWORD_RE = /\b(pass(word|wd)?|pwd|secret|pin)\b|密码|口令/i;
const TOTP_RE =
  /\b(totp|otp|2fa|mfa|one[-_ ]?time|auth(enticator)?[-_ ]?code|verify[-_ ]?code|passcode|token)\b|动态码|验证码|谷歌验证|口令码|双因素/i;
const USERNAME_RE =
  /\b(user(name|id)?|account|login|email|e-mail|mail|phone|mobile|tel|uin|uid|handle|member|identifier)\b|账号|帐号|用户名|登录名|邮箱|手机|电话/i;
const SEARCH_RE = /\b(search|query|keyword|filter|find)\b|搜索|查找|筛选/i;
const NEGATIVE_FIELD_RE =
  /\b(postal|zip|coupon|promo|discount|invite|referral|bank[-_ ]?code|swift|iban)\b|邮编|优惠码|邀请码/i;
const SUBMIT_RE =
  /\b(sign[- ]?in|log[- ]?in|login|submit|next|continue|verify|confirm|enter|go)\b|登录|登陆|登入|下一步|继续|验证|提交|确认/i;
const SIGNUP_INTENT_RE = /\b(sign[- ]?up|register|create[- ]?account|join)\b|注册|创建账号|新建账号/i;
const CHANGE_PWD_INTENT_RE =
  /\b(change[- ]?pass(word)?|reset[- ]?pass(word)?|update[- ]?pass(word)?|new[- ]?pass(word)?|set[- ]?pass(word)?)\b|修改密码|重置密码|新密码|设置密码|确认密码/i;
const NEGATIVE_BUTTON_RE =
  /\b(cancel|back|forgot|reset|register|sign[- ]?up|create|help|close|clear|show|hide|toggle|eye|send[- ]?code|resend|switch|passkey|sms|skip|log[- ]?out|sign[- ]?out)\b|取消|返回|忘记|找回|重置|注册|创建|帮助|关闭|清空|显示|隐藏|获取验证码|发送验证码|重新发送|切换账号|通行密钥|微信|支付宝|扫码|短信登录|跳过|退出/i;
const PURE_NEGATIVE_BUTTON_RE =
  /\b(cancel|back|forgot|reset|help|close|clear|show|hide|toggle|eye|send[- ]?code|resend|switch|passkey|sms|skip|log[- ]?out|sign[- ]?out)\b|取消|返回|忘记|找回|重置|帮助|关闭|清空|显示|隐藏|获取验证码|发送验证码|重新发送|切换账号|通行密钥|微信|支付宝|扫码|短信登录|跳过|退出/i;

function combinedMeta(c: RawScannedControl): string {
  return [c.autocomplete, c.name, c.id, c.placeholder, c.ariaLabel, c.labelText].filter(Boolean).join(' ');
}

function isEditableInput(c: RawScannedControl): boolean {
  if (c.tag !== 'input') return false;
  const ignored = new Set([
    'hidden',
    'checkbox',
    'radio',
    'submit',
    'button',
    'reset',
    'file',
    'image',
    'range',
    'color',
    'date',
    'time',
  ]);
  return !ignored.has(c.type);
}

function isButtonLike(c: RawScannedControl): boolean {
  if (c.tag === 'button') return true;
  if (c.tag === 'input' && (c.type === 'submit' || c.type === 'button' || c.type === 'image')) return true;
  return c.role === 'button';
}

function frameMetaOf(c: RawScannedControl): { frameId?: string; frameOrigin?: string } {
  return {
    ...(c.frameId ? { frameId: c.frameId } : {}),
    ...(c.frameOrigin ? { frameOrigin: c.frameOrigin } : {}),
  };
}

/** 生成精确绑定 `frameId` / `frameOrigin` 的 target（Closed Shadow 节点用 `backendNode` 精确锁定）。 */
function buildTarget(c: RawScannedControl): TargetInput {
  if (c.backendNodeId && c.backendNodeId > 0) {
    return { kind: 'backendNode', backendNodeId: c.backendNodeId, ...frameMetaOf(c) };
  }
  const frameMeta = frameMetaOf(c);
  if (c.inCrossOriginFrame) {
    const label = (c.ariaLabel || c.labelText || c.placeholder).trim();
    if (label) {
      if (isButtonLike(c)) return { kind: 'role', role: 'button', name: label, ...frameMeta };
      return { kind: 'label', text: label, ...frameMeta };
    }
    if (isButtonLike(c) && c.text.trim()) {
      return { kind: 'role', role: 'button', name: c.text.trim(), ...frameMeta };
    }
    if (c.selector && (c.frameId || c.frameOrigin)) {
      return { kind: 'selector', selector: c.selector, ...frameMeta };
    }
    return c.selector;
  }
  if ((c.inSameOriginFrame || c.frameId) && c.selector && c.frameId && c.frameOrigin) {
    return c.selector;
  }
  return c.selector;
}

function scorePassword(c: RawScannedControl): number {
  if (!isEditableInput(c)) return 0;
  if (NEGATIVE_FIELD_RE.test(combinedMeta(c))) return 0;
  let score = 0;
  if (c.type === 'password') score += 90;
  const ac = c.autocomplete.toLowerCase();
  // A-04：current-password 显著高于 new-password
  if (ac.includes('current-password')) score += 45;
  else if (ac.includes('new-password')) score += 10;
  if (PASSWORD_RE.test(combinedMeta(c))) score += 20;
  return score;
}

function scoreTotp(c: RawScannedControl): number {
  if (!isEditableInput(c) || c.type === 'password') return 0;
  const meta = combinedMeta(c);
  if (NEGATIVE_FIELD_RE.test(meta)) return 0;
  let score = 0;
  const ac = c.autocomplete.toLowerCase();
  if (ac.includes('one-time-code')) score += 95;
  if (TOTP_RE.test(meta)) score += 65;
  if (c.maxLength >= 4 && c.maxLength <= 8) {
    if (c.inputMode === 'numeric' || c.type === 'number' || c.type === 'tel') score += 25;
    else if (score > 0) score += 15;
  }
  if (SEARCH_RE.test(meta)) score -= 60;
  return Math.max(0, score);
}

function scoreUsername(c: RawScannedControl, passwords: RawScannedControl[]): number {
  if (!isEditableInput(c) || c.type === 'password') return 0;
  const meta = combinedMeta(c);
  if (c.type === 'search' || c.role === 'searchbox' || SEARCH_RE.test(meta)) return 0;
  if (NEGATIVE_FIELD_RE.test(meta)) return 0;
  if (c.autocomplete.toLowerCase().includes('one-time-code') || TOTP_RE.test(meta)) return 0;

  let score = 0;
  const ac = c.autocomplete.toLowerCase();
  if (ac.includes('username')) score += 90;
  else if (ac.includes('email')) score += 80;
  else if (ac.includes('tel')) score += 65;

  if (c.type === 'email') score += 55;
  else if (c.type === 'tel') score += 35;
  else if (c.type === 'text' || c.type === '') score += 15;

  if (USERNAME_RE.test(meta)) score += 55;

  for (const pwd of passwords) {
    if ((c.frameId ?? '') !== (pwd.frameId ?? '')) continue;
    if (c.formKey && c.formKey === pwd.formKey && c.order < pwd.order) {
      score += 45;
      break;
    }
    const dy = pwd.rect.y - c.rect.y;
    if (dy > 0 && dy < 240 && Math.abs(pwd.rect.x - c.rect.x) < 200) {
      score += 30;
      break;
    }
  }
  return score;
}

function scoreSubmit(c: RawScannedControl, anchors: RawScannedControl[]): number {
  if (!isButtonLike(c)) return 0;
  const text = [c.text, c.ariaLabel, c.id, c.name].filter(Boolean).join(' ').trim();
  const hasSubmitWord = SUBMIT_RE.test(text);
  const hasSignupWord = SIGNUP_INTENT_RE.test(text);
  const hasPureNegative = PURE_NEGATIVE_BUTTON_RE.test(text);

  if (hasPureNegative) return 0;
  // A-04：「登录 / 注册」二合一主按钮降权（-25 保底正分）而非直接归 0
  let dualButtonPenalty = 0;
  if (NEGATIVE_BUTTON_RE.test(text)) {
    if (hasSubmitWord && hasSignupWord) {
      dualButtonPenalty = 25;
    } else {
      return 0;
    }
  }

  let score = 0;
  if (c.type === 'submit') score += 55;
  if (hasSubmitWord) score += 60;

  for (const anchor of anchors) {
    if ((c.frameId ?? '') !== (anchor.frameId ?? '')) continue;
    if (c.formKey && c.formKey === anchor.formKey) {
      score += 40;
      break;
    }
    const dy = c.rect.y - anchor.rect.y;
    if (dy >= -20 && dy < 260) {
      score += 20;
      break;
    }
  }
  return Math.max(0, score - dualButtonPenalty);
}

/** A-05：识别同容器连续 4..8 格 `maxLength === 1` 的分段 OTP 输入框。 */
function detectSegmentedOtpGroup(controls: RawScannedControl[]): RawScannedControl[] | null {
  const candidates = controls.filter((c) => {
    if (!isEditableInput(c)) return false;
    if (c.maxLength !== 1) return false;
    const okType =
      c.type === 'tel' || c.type === 'text' || c.type === 'number' || c.type === 'password' || c.type === '';
    if (!okType) return false;
    const meta = [combinedMeta(c), c.formContextText ?? ''].join(' ');
    return (
      c.type === 'password' ||
      c.inputMode === 'numeric' ||
      c.autocomplete.toLowerCase().includes('one-time-code') ||
      TOTP_RE.test(meta) ||
      c.type === 'tel' ||
      c.type === 'number'
    );
  });
  if (candidates.length < 4) return null;

  const groups = new Map<string, RawScannedControl[]>();
  for (const c of candidates) {
    const key = `${c.frameId ?? ''}\0${c.formKey || 'root'}`;
    const arr = groups.get(key) ?? [];
    arr.push(c);
    groups.set(key, arr);
  }

  for (const group of groups.values()) {
    const sorted = [...group].sort((a, b) => a.order - b.order);
    if (sorted.length >= 4 && sorted.length <= 8) return sorted;
  }
  return null;
}

function toField(
  kind: LoginFieldKind,
  c: RawScannedControl,
  score: number,
  segmentedTargets?: TargetInput[],
): DetectedLoginField {
  const confidence = Math.min(1, Math.round((score / 130) * 100) / 100);
  return {
    kind,
    selector: c.selector,
    target: buildTarget(c),
    confidence,
    ...(c.labelText || c.ariaLabel || c.placeholder || c.text
      ? { label: (c.labelText || c.ariaLabel || c.placeholder || c.text).trim().slice(0, 80) }
      : {}),
    ...(c.autocomplete ? { autocomplete: c.autocomplete } : {}),
    ...(c.type ? { inputType: c.type } : {}),
    ...(c.frameId ? { frameId: c.frameId } : {}),
    ...(c.frameOrigin ? { frameOrigin: c.frameOrigin } : {}),
    ...(c.frameUrl ? { frameUrl: c.frameUrl } : {}),
    ...(c.inShadow ? { inShadow: true } : {}),
    ...(c.inSameOriginFrame ? { inSameOriginFrame: true } : {}),
    ...(c.inCrossOriginFrame ? { inCrossOriginFrame: true } : {}),
    ...(c.isSandboxed ? { isSandboxed: true } : {}),
    ...(c.readOnlyAntiAutofill ? { readOnlyAntiAutofill: true } : {}),
    ...(segmentedTargets?.length ? { segmentedTargets } : {}),
    rect: c.rect,
  };
}

/** 根据命中的字段集合判定当前登录页形态（单步 / 两步 / MFA / 无登录框）。 */
export function classifyLoginStep(fields: DetectedLoginFieldsResult['fields']): LoginStepKind {
  if (fields.username && fields.password) return 'single';
  if (fields.password) return 'password-only';
  if (fields.totp && !fields.username) return 'totp-only';
  if (fields.username) return 'username-only';
  return 'none';
}

/** A-04：按同组密码框数量、`autocomplete="new-password"` 与容器/按钮语义判定 `formKind`。 */
export function classifyFormKind(
  fields: DetectedLoginFieldsResult['fields'],
  passwordControls: RawScannedControl[],
  bestPassword?: RawScannedControl,
  bestSubmit?: RawScannedControl,
): LoginFormKind {
  if (!fields.username && !fields.password && !fields.totp) return 'unknown';
  if (fields.totp && !fields.password && !fields.username) return 'mfa';

  if (bestPassword) {
    const groupKey = `${bestPassword.frameId ?? ''}\0${bestPassword.formKey}`;
    const sameGroupPwds = passwordControls.filter((p) => `${p.frameId ?? ''}\0${p.formKey}` === groupKey);
    const contextText = [bestPassword.formContextText ?? '', bestSubmit?.text ?? '', bestSubmit?.ariaLabel ?? ''].join(
      ' ',
    );
    const hasNewPwd = sameGroupPwds.some((p) => p.autocomplete.toLowerCase().includes('new-password'));
    const submitLabel = [bestSubmit?.text, bestSubmit?.ariaLabel].filter(Boolean).join(' ');
    const hasDualSubmit = Boolean(submitLabel && SUBMIT_RE.test(submitLabel) && SIGNUP_INTENT_RE.test(submitLabel));

    if (sameGroupPwds.length >= 2) {
      if (CHANGE_PWD_INTENT_RE.test(contextText) && !fields.username) return 'change-password';
      return 'signup';
    }
    if (hasNewPwd && !hasDualSubmit) {
      if (CHANGE_PWD_INTENT_RE.test(contextText)) return 'change-password';
      if (SIGNUP_INTENT_RE.test(contextText)) return 'signup';
      // S2-P1-1：常见 SPA 登录页为防记住密码会在唯一密码框标 new-password，有用户名且无改密/注册意图时判为 login
      if (!fields.username) return 'change-password';
    }
  }
  return 'login';
}

/** 纯逻辑打分与择优：喂入扫描到的控件列表（及可选验证码探测结果），输出标准化登录框结果。 */
export function selectLoginFields(
  url: string,
  controls: RawScannedControl[],
  captcha?: DetectedCaptchaInfo,
): DetectedLoginFieldsResult {
  let host = '';
  try {
    host = new URL(url).hostname;
  } catch {
    host = '';
  }

  const segmentedOtp = detectSegmentedOtpGroup(controls);
  const segmentedSet = new Set(segmentedOtp ?? []);

  const scoredPasswords = controls
    .filter((c) => !segmentedSet.has(c))
    .map((c) => ({ c, score: scorePassword(c) }))
    .filter((item) => item.score >= 50)
    .sort((a, b) => b.score - a.score || a.c.order - b.c.order);

  const bestPassword = scoredPasswords[0];
  const passwordControls = scoredPasswords.map((item) => item.c);

  const scoredTotp = controls
    .filter((c) => c !== bestPassword?.c && !segmentedSet.has(c))
    .map((c) => ({ c, score: scoreTotp(c) }))
    .filter((item) => item.score >= 55)
    .sort((a, b) => b.score - a.score || a.c.order - b.c.order);
  const bestTotp = scoredTotp[0];

  const scoredUsername = controls
    .filter((c) => c !== bestPassword?.c && c !== bestTotp?.c && !segmentedSet.has(c))
    .map((c) => ({ c, score: scoreUsername(c, passwordControls) }))
    .filter((item) => item.score >= (bestPassword ? 40 : 60))
    .sort((a, b) => b.score - a.score || a.c.order - b.c.order);
  const bestUsername = scoredUsername[0];

  const anchors = [bestPassword?.c, bestUsername?.c, bestTotp?.c, segmentedOtp?.[0]].filter(
    Boolean,
  ) as RawScannedControl[];
  const scoredSubmit = anchors.length
    ? controls
        .map((c) => ({ c, score: scoreSubmit(c, anchors) }))
        .filter((item) => item.score >= 50)
        .sort((a, b) => b.score - a.score || a.c.order - b.c.order)
    : [];
  const bestSubmit = scoredSubmit[0];

  const fields: DetectedLoginFieldsResult['fields'] = {};
  if (bestUsername) fields.username = toField('username', bestUsername.c, bestUsername.score);
  if (bestPassword) fields.password = toField('password', bestPassword.c, bestPassword.score);
  if (segmentedOtp) {
    fields.totp = toField(
      'totp',
      segmentedOtp[0]!,
      120,
      segmentedOtp.map((cell) => buildTarget(cell)),
    );
  } else if (bestTotp) {
    fields.totp = toField('totp', bestTotp.c, bestTotp.score);
  }
  if (bestSubmit) fields.submit = toField('submit', bestSubmit.c, bestSubmit.score);

  const candidates: DetectedLoginField[] = [];
  for (const item of scoredUsername.slice(0, 3)) candidates.push(toField('username', item.c, item.score));
  for (const item of scoredPasswords.slice(0, 3)) candidates.push(toField('password', item.c, item.score));
  if (fields.totp && segmentedOtp) candidates.push(fields.totp);
  for (const item of scoredTotp.slice(0, 2)) candidates.push(toField('totp', item.c, item.score));
  for (const item of scoredSubmit.slice(0, 2)) candidates.push(toField('submit', item.c, item.score));

  const hasCaptcha = Boolean(captcha?.hasCaptcha);
  const formKind = classifyFormKind(fields, passwordControls, bestPassword?.c, bestSubmit?.c);

  return {
    url,
    host,
    step: classifyLoginStep(fields),
    hasCaptcha,
    ...(hasCaptcha && captcha?.captchaKind ? { captchaKind: captcha.captchaKind } : {}),
    formKind,
    fields,
    candidates,
  };
}
