/**
 * 隔离世界登录字段与 Captcha 扫描脚本 + Closed Shadow DOM CDP 兜底（无 Electron 依赖）。
 */
import type { PageContext } from './ctx.ts';
import type { DetectedCaptchaInfo, RawScannedControl } from './login-fields-scoring.ts';

/** 检查跨源 OOPIF 子会话 URL 是否命中知名验证码提供方。 */
export function detectCaptchaFromChildUrls(urls: readonly string[]): DetectedCaptchaInfo | null {
  for (const raw of urls) {
    const u = String(raw || '').toLowerCase();
    if (!u) continue;
    if (u.includes('google.com/recaptcha') || u.includes('recaptcha.net')) {
      return { hasCaptcha: true, captchaKind: 'recaptcha' };
    }
    if (u.includes('hcaptcha.com')) {
      return { hasCaptcha: true, captchaKind: 'hcaptcha' };
    }
    if (u.includes('challenges.cloudflare.com')) {
      return { hasCaptcha: true, captchaKind: 'turnstile' };
    }
    if (u.includes('geetest.com') || u.includes('geetest')) {
      return { hasCaptcha: true, captchaKind: 'geetest' };
    }
    if (u.includes('tcaptcha') || u.includes('captcha.gtimg.com')) {
      return { hasCaptcha: true, captchaKind: 'slider' };
    }
  }
  return null;
}

/**
 * 构造隔离世界扫描脚本（返回 `{ controls, captcha, isSandboxed }`）。
 * 纯只读 DOM 遍历，不写任何 window 属性或 DOM 标记；支持 open Shadow DOM、同源 iframe 祖先 `sandbox` 检测与分级蜜罐过滤。
 */
export function buildLoginFieldScanScript(): string {
  return `(() => {
    const out = [];
    const seen = new Set();
    let order = 0;

    const cssEsc = (value) => {
      if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') return CSS.escape(value);
      return String(value).replace(/([^a-zA-Z0-9_-])/g, '\\\\$1');
    };
    const attrEsc = (value) => String(value).replace(/\\\\/g, '\\\\\\\\').replace(/"/g, '\\\\"');

    const isClipHidden = (style) => {
      if (!style) return false;
      const cp = String(style.clipPath || '').toLowerCase();
      if (cp && (cp.includes('inset(50%') || cp.includes('inset(100%') || cp.includes('circle(0') || cp.includes('polygon(0 0, 0 0') || cp.includes('polygon(0px 0px, 0px 0px'))) {
        return true;
      }
      const clip = String(style.clip || '').toLowerCase().replace(/\\s+/g, '');
      if (clip === 'rect(0px,0px,0px,0px)' || clip === 'rect(1px,1px,1px,1px)') return true;
      return false;
    };

    const isIgnoredByAttr = (el) => {
      if (!el || typeof el.hasAttribute !== 'function') return false;
      if (el.hasAttribute('data-bwignore') || el.hasAttribute('data-1p-ignore')) return true;
      if (el.getAttribute('data-lpignore') === 'true') return true;
      if ((el.getAttribute('data-form-type') || '').toLowerCase() === 'other') return true;
      return false;
    };

    const isHiddenAncestor = (el) => {
      let cur = el;
      while (cur && cur.nodeType === 1) {
        if (cur.getAttribute?.('aria-hidden') === 'true' || cur.hasAttribute?.('inert')) return true;
        const win = cur.ownerDocument?.defaultView;
        const st = win?.getComputedStyle?.(cur);
        if (st) {
          if (st.display === 'none' || st.visibility === 'hidden' || st.visibility === 'collapse') return true;
          const op = Number(st.opacity);
          if (Number.isFinite(op) && op < 0.1) return true;
          if (isClipHidden(st)) return true;
        }
        cur = cur.parentElement || (cur.getRootNode && cur.getRootNode().host) || null;
      }
      return false;
    };

    const isHoneypotOrHidden = (el) => {
      if (!el || el.disabled) return true;
      if (isIgnoredByAttr(el)) return true;
      if (isHiddenAncestor(el)) return true;
      if (typeof el.getClientRects === 'function' && el.getClientRects().length === 0) return true;
      const rect = el.getBoundingClientRect();
      if (rect.width < 10 || rect.height < 10) return true;
      // S2-P2-2：叠加滚动偏移计算文档绝对坐标，避免长页下滚 >1000px 误杀顶部正常登录框
      const win = el.ownerDocument?.defaultView;
      const sx = Number(win?.scrollX ?? win?.pageXOffset ?? 0) || 0;
      const sy = Number(win?.scrollY ?? win?.pageYOffset ?? 0) || 0;
      if (rect.right + sx < -1000 || rect.bottom + sy < -1000 || rect.left + sx < -1000 || rect.top + sy < -1000) return true;
      const isReadOnly = Boolean(el.readOnly);
      if (isReadOnly && typeof el.tabIndex === 'number' && el.tabIndex < 0) return true;
      return false;
    };

    const isFrameChainSandboxed = (doc) => {
      let win = doc?.defaultView;
      for (let depth = 0; win && depth < 10; depth += 1) {
        let frameEl = null;
        try { frameEl = win.frameElement; } catch { frameEl = null; }
        if (!frameEl) break;
        if (typeof frameEl.hasAttribute === 'function' && frameEl.hasAttribute('sandbox')) return true;
        win = frameEl.ownerDocument?.defaultView;
      }
      return false;
    };

    const labelFor = (el) => {
      const parts = [];
      const doc = el.ownerDocument;
      if (el.id && doc) {
        try {
          const linked = doc.querySelector('label[for="' + attrEsc(el.id) + '"]');
          if (linked && linked.textContent) parts.push(linked.textContent.trim());
        } catch {}
      }
      const parentLabel = el.closest ? el.closest('label') : null;
      if (parentLabel && parentLabel.textContent) parts.push(parentLabel.textContent.trim());
      const labelledBy = el.getAttribute('aria-labelledby');
      if (labelledBy && doc) {
        for (const id of labelledBy.split(/\\s+/)) {
          const ref = doc.getElementById(id);
          if (ref && ref.textContent) parts.push(ref.textContent.trim());
        }
      }
      return parts.join(' ').replace(/\\s+/g, ' ').trim();
    };

    const uniqueSelector = (root, el) => {
      const tag = el.tagName.toLowerCase();
      const test = (sel) => {
        try {
          const matches = root.querySelectorAll(sel);
          return matches.length === 1 && matches[0] === el;
        } catch {
          return false;
        }
      };
      if (el.id && !/^[0-9a-f]{8}-[0-9a-f-]{27,}$/i.test(el.id)) {
        const s = '#' + cssEsc(el.id);
        if (test(s)) return s;
      }
      for (const attr of ['data-testid', 'data-test', 'data-qa']) {
        const val = el.getAttribute(attr);
        if (val) {
          const s = tag + '[' + attr + '="' + attrEsc(val) + '"]';
          if (test(s)) return s;
        }
      }
      const name = el.getAttribute('name');
      const type = (el.getAttribute('type') || '').toLowerCase();
      if (name) {
        const s1 = tag + '[name="' + attrEsc(name) + '"]' + (type ? '[type="' + attrEsc(type) + '"]' : '');
        if (test(s1)) return s1;
        const s2 = tag + '[name="' + attrEsc(name) + '"]';
        if (test(s2)) return s2;
      }
      const ac = el.getAttribute('autocomplete');
      if (ac && ac !== 'off' && ac !== 'on') {
        const s = tag + '[autocomplete="' + attrEsc(ac) + '"]';
        if (test(s)) return s;
      }
      const placeholder = el.getAttribute('placeholder');
      if (placeholder) {
        const s = tag + '[placeholder="' + attrEsc(placeholder) + '"]';
        if (test(s)) return s;
      }
      if (tag === 'input' && type) {
        const s = 'input[type="' + attrEsc(type) + '"]';
        if (test(s)) return s;
      }
      const segs = [];
      let cur = el;
      for (let depth = 0; cur && depth < 5 && cur.nodeType === 1; depth += 1) {
        const t = cur.tagName.toLowerCase();
        if (cur.id) {
          segs.unshift('#' + cssEsc(cur.id));
          break;
        }
        let idx = 1;
        let sib = cur.previousElementSibling;
        while (sib) {
          if (sib.tagName === cur.tagName) idx += 1;
          sib = sib.previousElementSibling;
        }
        segs.unshift(t + ':nth-of-type(' + idx + ')');
        cur = cur.parentElement;
      }
      return segs.join(' > ') || tag;
    };

    const formKeys = new WeakMap();
    const formTexts = new WeakMap();
    let formSeq = 0;
    const containerOf = (el) => {
      if (el.form) return el.form;
      if (typeof el.closest !== 'function') return null;
      return el.closest('form, [role="dialog"], [aria-modal="true"], fieldset, [role="form"]');
    };
    const formMeta = (el) => {
      const box = containerOf(el);
      if (!box) return { key: '', text: '' };
      if (!formKeys.has(box)) {
        formKeys.set(box, 'f' + (++formSeq));
        const rawText = String(box.innerText || box.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 260);
        formTexts.set(box, rawText);
      }
      return { key: formKeys.get(box), text: formTexts.get(box) || '' };
    };

    let detectedCaptcha = { hasCaptcha: false };
    const detectCaptchaInDoc = (doc) => {
      if (detectedCaptcha.hasCaptcha || !doc?.querySelector) return;
      if (doc.querySelector('.g-recaptcha, iframe[src*="recaptcha"], [data-sitekey][class*="recaptcha"]')) {
        detectedCaptcha = { hasCaptcha: true, captchaKind: 'recaptcha' }; return;
      }
      if (doc.querySelector('.h-captcha, iframe[src*="hcaptcha.com"]')) {
        detectedCaptcha = { hasCaptcha: true, captchaKind: 'hcaptcha' }; return;
      }
      if (doc.querySelector('.cf-turnstile, iframe[src*="challenges.cloudflare.com"]')) {
        detectedCaptcha = { hasCaptcha: true, captchaKind: 'turnstile' }; return;
      }
      if (doc.querySelector('.geetest_holder, .geetest_widget, iframe[src*="geetest"]')) {
        detectedCaptcha = { hasCaptcha: true, captchaKind: 'geetest' }; return;
      }
      const bodyText = String(doc.body?.innerText || '').slice(0, 2000);
      if (doc.querySelector('#nc_1_wrapper, .nc-container, #tcaptcha_iframe, .tcaptcha-transform') || /向右滑动|拖动滑块|slide to verify/i.test(bodyText)) {
        detectedCaptcha = { hasCaptcha: true, captchaKind: 'slider' }; return;
      }
      const imgCaptchas = Array.from(doc.querySelectorAll('img[src*="captcha" i], img[alt*="验证码"], img[alt*="captcha" i], canvas[id*="captcha" i]'));
      const captchaInputs = Array.from(doc.querySelectorAll('input[name*="captcha" i], input[placeholder*="验证码"], input[placeholder*="captcha" i]'));
      const isVisibleCaptchaEl = (el) => {
        if (!el || isHiddenAncestor(el)) return false;
        const r = el.getBoundingClientRect();
        return r.width >= 10 && r.height >= 10;
      };
      if (imgCaptchas.some(isVisibleCaptchaEl) && captchaInputs.some(isVisibleCaptchaEl)) {
        detectedCaptcha = { hasCaptcha: true, captchaKind: 'image' };
      }
    };

    const walk = (root, inShadow, inSameOriginFrame, sandboxed, offsetX, offsetY) => {
      if (!root) return;
      detectCaptchaInDoc(root);
      let controls = [];
      try {
        controls = Array.from(root.querySelectorAll('input, button, [role="button"]'));
      } catch {
        controls = [];
      }
      for (const el of controls) {
        if (seen.has(el) || isHoneypotOrHidden(el)) continue;
        seen.add(el);
        const rect = el.getBoundingClientRect();
        const tag = el.tagName.toLowerCase();
        const type = tag === 'input' ? (el.getAttribute('type') || 'text').toLowerCase() : (el.getAttribute('type') || '').toLowerCase();
        const fm = formMeta(el);
        const item = {
          tag,
          type,
          role: (el.getAttribute('role') || '').toLowerCase(),
          autocomplete: el.getAttribute('autocomplete') || '',
          name: el.getAttribute('name') || '',
          id: el.id || '',
          placeholder: el.getAttribute('placeholder') || '',
          ariaLabel: el.getAttribute('aria-label') || '',
          labelText: labelFor(el),
          text: (el.innerText || el.textContent || el.getAttribute('value') || '').replace(/\\s+/g, ' ').trim().slice(0, 80),
          inputMode: (el.getAttribute('inputmode') || '').toLowerCase(),
          maxLength: typeof el.maxLength === 'number' && el.maxLength > 0 ? el.maxLength : 0,
          formKey: fm.key,
          formContextText: fm.text,
          selector: uniqueSelector(root, el),
          inShadow,
          inSameOriginFrame,
          isSandboxed: Boolean(sandboxed),
          ...(tag === 'input' && el.readOnly ? { readOnlyAntiAutofill: true } : {}),
          rect: {
            x: Math.round(rect.x + offsetX),
            y: Math.round(rect.y + offsetY),
            width: Math.round(rect.width),
            height: Math.round(rect.height),
          },
          order: order++,
        };
        out.push(item);
      }
      let all = [];
      try {
        all = Array.from(root.querySelectorAll('*'));
      } catch {
        all = [];
      }
      for (const el of all) {
        if (el.shadowRoot) {
          walk(el.shadowRoot, true, inSameOriginFrame, sandboxed, offsetX, offsetY);
        }
        if (el.tagName === 'IFRAME') {
          try {
            const doc = el.contentDocument;
            if (doc) {
              const r = el.getBoundingClientRect();
              const childSandboxed = sandboxed || el.hasAttribute('sandbox');
              walk(doc, inShadow, true, childSandboxed, offsetX + r.x, offsetY + r.y);
            }
          } catch {}
        }
      }
    };

    const rootSandboxed = isFrameChainSandboxed(document);
    walk(document, false, false, rootSandboxed, 0, 0);
    return { controls: out, captcha: detectedCaptcha, isSandboxed: rootSandboxed };
  })()`;
}

interface CdpDomNode {
  nodeType?: number;
  nodeName?: string;
  backendNodeId?: number;
  attributes?: string[];
  children?: CdpDomNode[];
  shadowRoots?: Array<CdpDomNode & { shadowRootType?: string }>;
  contentDocument?: CdpDomNode;
}

function attrMapOf(attrs?: string[]): Record<string, string> {
  const map: Record<string, string> = {};
  if (!Array.isArray(attrs)) return map;
  for (let i = 0; i < attrs.length - 1; i += 2) {
    const k = attrs[i];
    if (typeof k === 'string') map[k.toLowerCase()] = String(attrs[i + 1] ?? '');
  }
  return map;
}

interface ClosedShadowCandidate {
  backendNodeId: number;
  nodeName: string;
  attrs: Record<string, string>;
  isSandboxed?: boolean;
}

async function inspectClosedShadowCandidate(
  ctx: PageContext,
  item: ClosedShadowCandidate,
  meta: {
    sessionId?: string;
    frameId?: string;
    frameOrigin?: string;
    frameUrl?: string;
    inCrossOriginFrame: boolean;
    isSandboxed: boolean;
    order: number;
  },
): Promise<RawScannedControl | null> {
  const box = await ctx.sendOn<{ model?: { content?: number[] } }>(meta.sessionId, 'DOM.getBoxModel', {
    backendNodeId: item.backendNodeId,
  });
  const content = box?.model?.content;
  if (!content || content.length < 8) return null;
  const xs = [content[0]!, content[2]!, content[4]!, content[6]!];
  const ys = [content[1]!, content[3]!, content[5]!, content[7]!];
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  const width = Math.max(...xs) - x;
  const height = Math.max(...ys) - y;
  if (width < 10 || height < 10) return null;

  const resolved = await ctx.sendOn<{ object?: { objectId?: string } }>(meta.sessionId, 'DOM.resolveNode', {
    backendNodeId: item.backendNodeId,
  });
  const objectId = resolved?.object?.objectId;
  if (!objectId) return null;
  try {
    const metaRes = await ctx.sendOn<{
      result?: { value?: Record<string, unknown> };
    }>(meta.sessionId, 'Runtime.callFunctionOn', {
      objectId,
      returnByValue: true,
      functionDeclaration: `function () {
        const el = this;
        const st = el.ownerDocument?.defaultView?.getComputedStyle?.(el);
        const hidden = !el || Boolean(el.disabled) || el.getAttribute?.('aria-hidden') === 'true' ||
          el.hasAttribute?.('data-bwignore') || el.hasAttribute?.('data-1p-ignore') ||
          (st && (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) < 0.1));
        return {
          hidden,
          readOnly: Boolean(el.readOnly),
          text: String(el.innerText || el.textContent || el.getAttribute?.('value') || '').replace(/\\s+/g, ' ').trim().slice(0, 80),
          type: String(el.getAttribute?.('type') || '').toLowerCase(),
          autocomplete: String(el.getAttribute?.('autocomplete') || ''),
          name: String(el.getAttribute?.('name') || ''),
          id: String(el.id || ''),
          placeholder: String(el.getAttribute?.('placeholder') || ''),
          ariaLabel: String(el.getAttribute?.('aria-label') || ''),
          inputMode: String(el.getAttribute?.('inputmode') || '').toLowerCase(),
          maxLength: typeof el.maxLength === 'number' && el.maxLength > 0 ? el.maxLength : 0,
        };
      }`,
    });
    const m = metaRes?.result?.value;
    if (!m || m.hidden) return null;
    const str = (k: string, fallback = '') => (typeof m[k] === 'string' ? (m[k] as string) : fallback);
    const id = str('id', item.attrs.id ?? '');
    return {
      tag: item.nodeName,
      type: item.nodeName === 'input' ? str('type', 'text') || 'text' : str('type'),
      role: (item.attrs.role ?? '').toLowerCase(),
      autocomplete: str('autocomplete', item.attrs.autocomplete ?? ''),
      name: str('name', item.attrs.name ?? ''),
      id,
      placeholder: str('placeholder', item.attrs.placeholder ?? ''),
      ariaLabel: str('ariaLabel', item.attrs['aria-label'] ?? ''),
      labelText: '',
      text: str('text'),
      inputMode: str('inputMode'),
      maxLength: typeof m.maxLength === 'number' ? m.maxLength : 0,
      formKey: 'closed-shadow',
      selector: id ? `#${id}` : item.nodeName,
      inShadow: true,
      inSameOriginFrame: false,
      inCrossOriginFrame: meta.inCrossOriginFrame,
      isSandboxed: meta.isSandboxed,
      ...(m.readOnly && item.nodeName === 'input' ? { readOnlyAntiAutofill: true } : {}),
      backendNodeId: item.backendNodeId,
      ...(meta.frameId ? { frameId: meta.frameId } : {}),
      ...(meta.frameOrigin ? { frameOrigin: meta.frameOrigin } : {}),
      ...(meta.frameUrl ? { frameUrl: meta.frameUrl } : {}),
      rect: { x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) },
      order: meta.order,
    };
  } finally {
    await ctx.sendOn(meta.sessionId, 'Runtime.releaseObject', { objectId }).catch((err: unknown) => {
      console.warn('[browser:closedShadow] releaseObject failed:', err instanceof Error ? err.message : String(err));
    });
  }
}

/**
 * A-09：Closed Shadow DOM 探测兜底（主扫描 step === 'none' 时启用）。
 * 通过 `DOM.getDocument({ depth: -1, pierce: true })` 递归查找闭合影子根内的 input / button，
 * 返回精确绑定 `{ backendNodeId, frameId }` 的候选控件。
 */
export async function scanClosedShadowControls(
  ctx: PageContext,
  sessionId: string | undefined,
  frameId: string | undefined,
  frameOrigin: string | undefined,
  frameUrl: string | undefined,
  inCrossOriginFrame: boolean,
  isSandboxed: boolean,
): Promise<RawScannedControl[]> {
  let root: CdpDomNode | undefined;
  try {
    const doc = await ctx.sendOn<{ root?: CdpDomNode }>(sessionId, 'DOM.getDocument', { depth: -1, pierce: true });
    root = doc?.root;
  } catch (err) {
    console.warn('[browser:loginFields] pierceDoc failed:', err instanceof Error ? err.message : String(err));
    return [];
  }
  if (!root) return [];

  const found: ClosedShadowCandidate[] = [];
  const walk = (node: CdpDomNode | undefined, insideClosed: boolean, frameSandboxed: boolean) => {
    if (!node || found.length >= 24) return;
    const tag = String(node.nodeName ?? '').toLowerCase();
    const attrs = attrMapOf(node.attributes);
    if (insideClosed && node.nodeType === 1 && typeof node.backendNodeId === 'number') {
      if (tag === 'input' || tag === 'button' || (attrs.role ?? '').toLowerCase() === 'button') {
        found.push({ backendNodeId: node.backendNodeId, nodeName: tag, attrs, isSandboxed: frameSandboxed });
      }
    }
    const nextFrameSandboxed = tag === 'iframe' ? frameSandboxed || Object.hasOwn(attrs, 'sandbox') : frameSandboxed;
    for (const c of node.children ?? []) walk(c, insideClosed, frameSandboxed);
    for (const s of node.shadowRoots ?? []) walk(s, insideClosed || s.shadowRootType === 'closed', frameSandboxed);
    if (node.contentDocument) walk(node.contentDocument, insideClosed, nextFrameSandboxed);
  };
  walk(root, false, isSandboxed);
  if (found.length === 0) return [];

  const out: RawScannedControl[] = [];
  let order = 1000;
  for (const item of found) {
    try {
      const control = await inspectClosedShadowCandidate(ctx, item, {
        sessionId,
        frameId,
        frameOrigin,
        frameUrl,
        inCrossOriginFrame,
        isSandboxed: Boolean(item.isSandboxed ?? isSandboxed),
        order: order++,
      });
      if (control) out.push(control);
    } catch (err) {
      console.warn('[browser:closedShadow] inspect failed:', err instanceof Error ? err.message : String(err));
    }
  }
  return out;
}

export function mergeCaptchaInfo(
  a: DetectedCaptchaInfo | null | undefined,
  b: DetectedCaptchaInfo | null | undefined,
): DetectedCaptchaInfo {
  if (a?.hasCaptcha) return { hasCaptcha: true, captchaKind: a.captchaKind };
  if (b?.hasCaptcha) return { hasCaptcha: true, captchaKind: b.captchaKind };
  return { hasCaptcha: false };
}
