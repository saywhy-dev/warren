/**
 * CDP 白名单 / 路径护栏 / fetch 凭据默认。纯函数，可单测。
 *
 * `page.cdp` 选的是发送会话，不缩小作用域（Ego clearing-state 同款警告）——
 * 所以整 profile 级的方法一律禁掉，只给单 origin 版。
 */
import { realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { warrenHome } from '../paths.ts';

/** 允许的 CDP 域。域外一切方法直接 CDP_BLOCKED。 */
const ALLOWED_DOMAINS = new Set(['Page', 'Runtime', 'DOM', 'Accessibility', 'Input', 'Emulation', 'Overlay']);

/** 域内也要禁的方法。 */
const DENIED_METHODS = new Set([
  'Network.clearBrowserCookies',
  'Network.clearBrowserCache',
  'Storage.clearCookies', // 无 scope 版会清整 profile；单 origin 版走 clearDataForOrigin
  'Storage.clearDataForOrigin', // 必须走 RPC（带 origin 校验），不许 raw cdp
  'DOM.setFileInputFiles', // 绕过路径护栏读任意本地文件，必须走 browser.setInputFiles
  'Page.setDownloadBehavior', // 绕过下载路径护栏改写下载目录
  'Page.addScriptToEvaluateOnNewDocument', // 持久注入任意脚本到后续导航文档
  'Runtime.addBinding', // 暴露主世界全局回调桥
]);

export function checkCdpAllowed(method: string): void {
  if (typeof method !== 'string' || !/^[A-Za-z]+\.[A-Za-z]+$/.test(method)) {
    throw Object.assign(new Error(`CDP_BLOCKED 非法方法名: ${method}`), { code: 'CDP_BLOCKED' });
  }
  const [domain] = method.split('.');
  // Browser.* / Target.* 全体禁掉：先紧后松（连 getVersion 这种只读也不放）
  if (domain === 'Browser' || domain === 'Target') {
    throw Object.assign(new Error(`CDP_BLOCKED ${method}（Browser/Target 域不开放）`), {
      code: 'CDP_BLOCKED',
    });
  }
  if (!ALLOWED_DOMAINS.has(domain)) {
    throw Object.assign(new Error(`CDP_BLOCKED ${method}（域未开放）`), { code: 'CDP_BLOCKED' });
  }
  if (DENIED_METHODS.has(method)) {
    throw Object.assign(new Error(`CDP_BLOCKED ${method}（整 profile 级操作不开放）`), {
      code: 'CDP_BLOCKED',
    });
  }
  // Network.* / Storage.* 不在 ALLOWED 里，上面的域检查已拦；这里兜底防以后放宽域时漏网
}

/** 对尚不存在的目标路径，沿最近已存在的父目录做 realpath 解析，彻底阻断符号链接逃逸。 */
function resolveRealPathBestEffort(target: string): string {
  const suffixes: string[] = [];
  let cursor = path.resolve(target);
  while (true) {
    try {
      const real = realpathSync(cursor);
      return suffixes.length > 0 ? path.join(real, ...suffixes.reverse()) : real;
    } catch {
      const parent = path.dirname(cursor);
      if (parent === cursor) return path.resolve(target);
      suffixes.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

function isWithinRoot(candidate: string, root: string): boolean {
  const cleanRoot = root.endsWith(path.sep) && root.length > 1 ? root.slice(0, -1) : root;
  return candidate === cleanRoot || candidate.startsWith(cleanRoot + path.sep);
}

/** 写下载/上传目标路径的护栏。返回净化后的绝对路径。 */
export function guardSavePath(input: string): string {
  if (typeof input !== 'string' || !input) {
    throw Object.assign(new Error(`PATH_DENIED 空路径`), { code: 'PATH_DENIED' });
  }
  if (!path.isAbsolute(input)) {
    throw Object.assign(new Error(`PATH_DENIED 须绝对路径: ${input}`), { code: 'PATH_DENIED' });
  }
  const normalized = path.normalize(input);
  const resolvedReal = resolveRealPathBestEffort(normalized);
  const candidates = resolvedReal === normalized ? [normalized] : [normalized, resolvedReal];

  // 数据根（默认 ~/.warren，WARREN_HOME 可覆盖）：整个根与符号链接真实根都护住
  const dataRoot = warrenHome();
  const realDataRoot = resolveRealPathBestEffort(dataRoot);
  for (const candidate of candidates) {
    if (isWithinRoot(candidate, dataRoot) || isWithinRoot(candidate, realDataRoot)) {
      throw Object.assign(new Error(`PATH_DENIED 禁止读写 ${dataRoot} 数据目录`), {
        code: 'PATH_DENIED',
      });
    }
  }

  // 用户主目录下的高敏凭据/密钥目录
  const home = os.homedir();
  const sensitiveHomeRel = [
    '.ssh',
    '.aws',
    '.gnupg',
    '.kube',
    '.docker',
    '.npmrc',
    '.netrc',
    '.git-credentials',
    'Library/Keychains',
  ];
  for (const rel of sensitiveHomeRel) {
    const rawRoot = path.join(home, rel);
    const realRoot = resolveRealPathBestEffort(rawRoot);
    for (const candidate of candidates) {
      if (isWithinRoot(candidate, rawRoot) || isWithinRoot(candidate, realRoot)) {
        throw Object.assign(new Error(`PATH_DENIED 禁止访问敏感凭据路径: ${input}`), {
          code: 'PATH_DENIED',
        });
      }
    }
  }

  const SYS_DIRS = [
    '/etc/',
    '/bin/',
    '/sbin/',
    '/usr/bin/',
    '/usr/sbin/',
    '/System/',
    '/private/etc/',
    '/private/var/db/',
  ];
  if (process.platform !== 'win32') {
    for (const d of SYS_DIRS) {
      for (const candidate of candidates) {
        if (isWithinRoot(candidate, d)) {
          throw Object.assign(new Error(`PATH_DENIED 禁止读写系统目录: ${input}`), {
            code: 'PATH_DENIED',
          });
        }
      }
    }
  }
  return normalized;
}

/** 同站判断：fetch 缺省同站 include、跨站 omit。 */
export function isSameOrigin(pageUrl: string, target: string): boolean {
  if (!URL.canParse(pageUrl) || !URL.canParse(target, pageUrl)) return false;
  return new URL(pageUrl).origin === new URL(target, pageUrl).origin;
}

export function defaultCredentials(pageUrl: string, target: string, explicit?: 'omit' | 'include'): 'omit' | 'include' {
  if (explicit === 'omit' || explicit === 'include') return explicit;
  return isSameOrigin(pageUrl, target) ? 'include' : 'omit';
}

/** 上传文件必须存在、可读、非目录。调用方在 main 里做 fs 检查，这里只做形状校验。 */
export function checkInputFiles(paths: unknown): string[] {
  const list = Array.isArray(paths) ? paths : [paths];
  if (list.length === 0 || list.some((p) => typeof p !== 'string' || !p)) {
    throw Object.assign(new Error('PATH_DENIED 文件路径非法'), { code: 'PATH_DENIED' });
  }
  for (const p of list as string[]) guardSavePath(p);
  return list as string[];
}

/** 下载文件名消毒：只留 basename，去掉路径穿越。 */
export function sanitizeFilename(name: string): string {
  const base = path
    .basename(String(name || 'download'))
    .replace(/[^\w.\-()[\]{} ]+/g, '_')
    .slice(0, 128);
  return base || 'download';
}

/**
 * `vault.fill` 的域名名单（抄 Browser Use `secret_bindings.allowedDomains`）：
 * 裸 host，子域继承（`example.com` 放行 `a.example.com`）。不传名单 = 不限。
 */
export function hostAllowed(host: string, domains?: string[]): boolean {
  if (!domains || domains.length === 0) return true;
  const h = String(host || '').toLowerCase();
  if (!h) return false;
  return domains.some((raw) => {
    const d = String(raw || '')
      .trim()
      .toLowerCase()
      .replace(/^\./, '');
    if (!d) return false;
    return h === d || h.endsWith(`.${d}`);
  });
}
