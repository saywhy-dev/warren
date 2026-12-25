/**
 * 账号编辑器纯前端校验与字符上限常量（对齐后端 app-service.js / domain-policy.js）。
 * 无构建纯浏览器 ESM：严禁 JSX、TS 语法、CSS import 或裸 npm 包。
 */

export const EMPTY_ACCOUNT_FORM = {
  name: '',
  url: '',
  username: '',
  password: '',
  totpSecret: '',
  tags: '',
  note: '',
  pinned: false,
  urlsText: '',
  allowedHostsText: '',
  displayAliasesText: '',
  envIdsText: '',
  matchMode: 'auto',
  appHintsText: '',
  manualVerificationHint: '',
  selUsername: '',
  selPassword: '',
  selTotp: '',
  selSubmit: '',
  extraRows: [],
};

export const SELECTOR_FIELDS = [
  ['selUsername', '账号选择器 (username)', '#username 或 {"kind":"label","text":"账号"}'],
  ['selPassword', '密码选择器 (password)', 'input[type="password"]'],
  ['selTotp', 'TOTP 选择器 (totp)', 'input[autocomplete="one-time-code"]'],
  ['selSubmit', '提交按钮选择器 (submit)', 'button[type="submit"]'],
];

export const ADVANCED_MATCH_FIELDS = [
  ['urlsText', '额外匹配网址（urls）', '每行或逗号分隔多个备用登录 URL', true, 'min-h-16 font-mono text-xs'],
  [
    'allowedHostsText',
    '域名白名单（allowedHosts）',
    '例如：login.example.com, *.example.com',
    true,
    'min-h-16 font-mono text-xs',
  ],
  ['displayAliasesText', '显示别名（displayAliases）', '逗号分隔别名或备用域名', false, ''],
  ['envIdsText', '偏好环境 ID（envIds）', '逗号分隔环境 ID，如：cap, dev', false, 'font-mono text-xs'],
];

export const ACCOUNT_LIMITS = {
  name: 200,
  url: 2000,
  username: 500,
  password: 4096,
  totpSecret: 1000,
  tags: 500,
  note: 20000,
  manualVerificationHint: 1000,
};

const HOST_LABEL_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/i;

function isValidHostEntry(entry) {
  let cleaned = String(entry || '')
    .trim()
    .toLowerCase()
    .replace(/^\*\./, '');
  if (
    !cleaned ||
    /\s/.test(cleaned) ||
    cleaned.includes('://') ||
    cleaned.includes('/') ||
    cleaned.includes('*') ||
    cleaned.includes('..')
  ) {
    return false;
  }
  if (cleaned.endsWith('.')) cleaned = cleaned.slice(0, -1);
  if (!cleaned) return false;
  if (cleaned.startsWith('[')) {
    const closeIdx = cleaned.indexOf(']');
    if (closeIdx < 0) return false;
    const ipv6 = cleaned.slice(0, closeIdx + 1);
    const rest = cleaned.slice(closeIdx + 1);
    if (rest && (!/^:\d{1,5}$/.test(rest) || Number(rest.slice(1)) < 1 || Number(rest.slice(1)) > 65535)) {
      return false;
    }
    return typeof URL.canParse === 'function' ? URL.canParse(`http://${ipv6}`) : true;
  }
  const colonIdx = cleaned.lastIndexOf(':');
  if (colonIdx > 0 && cleaned.indexOf(':') === colonIdx) {
    const port = cleaned.slice(colonIdx + 1);
    if (!/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535) return false;
    cleaned = cleaned.slice(0, colonIdx);
    if (cleaned.endsWith('.')) cleaned = cleaned.slice(0, -1);
  }
  if (cleaned === 'localhost') return true;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(cleaned)) {
    return cleaned.split('.').every((part) => Number(part) >= 0 && Number(part) <= 255);
  }
  if (/^\d+(\.\d+)*$/.test(cleaned)) return false;
  const labels = cleaned.split('.');
  return labels.length >= 1 && labels.every((label) => HOST_LABEL_RE.test(label));
}

function isValidUrlInput(rawUrl) {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return true;
  const candidate = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed) ? trimmed : `https://${trimmed}`;
  if (typeof URL.canParse === 'function' && !URL.canParse(candidate)) return false;
  const parsed = new URL(candidate);
  if (!['http:', 'https:'].includes(parsed.protocol)) return false;
  return isValidHostEntry(parsed.hostname);
}

export function validateAccountForm(form, splitListText) {
  const errors = {};
  const name = String(form.name || '').trim();
  if (!name) {
    errors.name = '站点名称不能为空';
  } else if (name.length > ACCOUNT_LIMITS.name) {
    errors.name = `站点名称不能超过 ${ACCOUNT_LIMITS.name} 个字符`;
  }

  const url = String(form.url || '').trim();
  if (url.length > ACCOUNT_LIMITS.url) {
    errors.url = `主网址不能超过 ${ACCOUNT_LIMITS.url} 个字符`;
  } else if (url && !isValidUrlInput(url)) {
    errors.url = '网址格式无效（支持 http/https 或有效域名）';
  }

  if (String(form.username || '').length > ACCOUNT_LIMITS.username) {
    errors.username = `用户名不能超过 ${ACCOUNT_LIMITS.username} 个字符`;
  }
  if (String(form.password || '').length > ACCOUNT_LIMITS.password) {
    errors.password = `密码不能超过 ${ACCOUNT_LIMITS.password} 个字符`;
  }
  if (String(form.totpSecret || '').trim().length > ACCOUNT_LIMITS.totpSecret) {
    errors.totpSecret = `TOTP 密钥不能超过 ${ACCOUNT_LIMITS.totpSecret} 个字符`;
  }
  if (String(form.tags || '').length > ACCOUNT_LIMITS.tags) {
    errors.tags = `标签不能超过 ${ACCOUNT_LIMITS.tags} 个字符`;
  }
  if (String(form.note || '').length > ACCOUNT_LIMITS.note) {
    errors.note = `备注不能超过 ${ACCOUNT_LIMITS.note} 个字符`;
  }
  if (String(form.manualVerificationHint || '').length > ACCOUNT_LIMITS.manualVerificationHint) {
    errors.manualVerificationHint = `人工验证提示不能超过 ${ACCOUNT_LIMITS.manualVerificationHint} 个字符`;
  }

  const hosts = splitListText(form.allowedHostsText);
  const badHost = hosts.find((item) => !isValidHostEntry(item));
  if (badHost) {
    errors.allowedHostsText = `域名白名单格式无效：${badHost}`;
  }

  const firstError = Object.values(errors)[0] || '';
  return { errors, firstError };
}
