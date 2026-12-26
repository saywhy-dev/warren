/**
 * 隔离世界 DOM 补盲与隐私加固（从 `snapshot.ts` 拆分，支持主会话 + 同源 iframe + OOPIF 子会话）。
 */
import type { AxNode, ViewportMetrics } from '../../shared/types.ts';
import { ignoreExpectedCleanupError } from '../../shared/expected-error.ts';
import type { PageContext } from './ctx.ts';
import { sessionOfAxNode, tagAxNodeSession } from './ax-tree.ts';

interface DomAugmentResult {
  passwordIndices: number[];
  hiddenGhostIndices: number[];
  urls: Record<number, string>;
  extras: Array<{ idx: number; role: string; name: string; cursorInteractive?: boolean; hiddenInput?: boolean }>;
  boxes?: Record<number, { x: number; y: number; width: number; height: number }>;
  viewport?: ViewportMetrics;
  viewportBands?: { above: number[]; inside: number[]; below: number[] };
}

export interface AugmentFrameOptions {
  urls?: boolean;
  includeCursor?: boolean;
  boxes?: boolean;
  viewportFilter?: boolean;
  frameId?: string;
  loaderId?: string;
  sessionId?: string;
}

function buildAugmentExpression(options: AugmentFrameOptions): string {
  const optsJson = JSON.stringify({
    urls: Boolean(options.urls),
    includeCursor: Boolean(options.includeCursor),
    boxes: Boolean(options.boxes),
    viewportFilter: Boolean(options.viewportFilter),
    isMainFrame: !options.sessionId,
  });
  return `(() => {
    const opts = ${optsJson};
    const tagGetter = Object.getOwnPropertyDescriptor(Element.prototype, 'tagName')?.get;
    const safeTag = (n) => {
      try { return n && n.nodeType === 1 ? String(tagGetter ? tagGetter.call(n) : n.tagName).toLowerCase() : ''; }
      catch { return ''; }
    };
    const clean = (s) => String(s || '').replace(/\\s+/g, ' ').trim();
    const isVisible = (el) => {
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse' || Number(cs.opacity) === 0) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    const vw = Math.max(1, innerWidth || document.documentElement?.clientWidth || 1280);
    const vh = Math.max(1, innerHeight || document.documentElement?.clientHeight || 800);
    const sx = Math.max(0, Math.round(scrollX || 0));
    const sy = Math.max(0, Math.round(scrollY || 0));
    const pw = Math.max(vw, Math.round(document.documentElement?.scrollWidth || vw));
    const ph = Math.max(vh, Math.round(document.documentElement?.scrollHeight || vh));
    const belowPx = Math.max(0, ph - (sy + vh));
    const maxScrollY = Math.max(0, ph - vh);
    const viewport = opts.isMainFrame ? {
      width: vw, height: vh, scrollX: sx, scrollY: sy, scrollWidth: pw, scrollHeight: ph,
      abovePx: sy, belowPx,
      scrollPercentY: maxScrollY > 0 ? Math.min(100, Math.round((sy / maxScrollY) * 100)) : 100,
    } : undefined;

    const collected = [];
    const passwordIndices = [];
    const hiddenGhostIndices = [];
    const urls = {};
    const extras = [];
    const extraRecords = [];
    const boxes = {};
    const viewportBands = opts.viewportFilter ? { above: [], inside: [], below: [] } : undefined;
    const seen = new Set();
    const pushEl = (el) => { const idx = collected.length; collected.push(el); return idx; };
    const ARIA_INTERACTIVE_RE = /^(button|link|textbox|checkbox|radio|combobox|menuitem|tab|switch|slider|searchbox|option|treeitem|listbox|gridcell)$/;
    const ARIA_LEAF_RE = /^(button|link|menuitem|option|tab|checkbox|radio|switch|treeitem)$/;
    const CONTAINER_TAG_RE = /^(ul|ol|menu|nav|select|tbody|table|thead|tfoot|div|section|article|main|aside|form|fieldset|header|footer|dl)$/;
    const isInteractiveEl = (el, tag) => {
      if (/^(a|button|input|select|textarea|summary|option)$/.test(tag)) return true;
      const role = (el.getAttribute('role') || '').toLowerCase();
      if (ARIA_INTERACTIVE_RE.test(role)) return true;
      return el.isContentEditable || (el.hasAttribute('tabindex') && Number(el.getAttribute('tabindex')) >= 0);
    };
    const isNativeOrAriaInteractive = (node, nodeTag, leafOnly) => {
      if ((nodeTag === 'a' && node.hasAttribute('href')) || /^(button|input|select|textarea|summary|option)$/.test(nodeTag)) return true;
      const r = (node.getAttribute('role') || '').toLowerCase();
      return leafOnly ? ARIA_LEAF_RE.test(r) : ARIA_INTERACTIVE_RE.test(r);
    };
    const getElText = (node) => clean(node.getAttribute('aria-label') || node.getAttribute('title') || node.innerText || node.textContent);
    const isNotHidden = (node) => {
      const ncs = getComputedStyle(node);
      if (ncs.display === 'none' || ncs.visibility === 'hidden' || ncs.visibility === 'collapse' || Number(ncs.opacity) === 0) return false;
      const nr = node.getBoundingClientRect();
      return nr.width > 0 || nr.height > 0 || Boolean(node.getClientRects && node.getClientRects().length > 0);
    };
    const isCompositeContainerOrWrapper = (el, tag, cs, text) => {
      const elNoSpace = text.replace(/\\s+/g, '').toLowerCase();
      let allDesc;
      try { allDesc = el.querySelectorAll('*'); } catch { return false; }
      if (elNoSpace.length > 0) {
        for (const d of allDesc) {
          const dTag = safeTag(d);
          if (!isNativeOrAriaInteractive(d, dTag, true)) continue;
          if (!isNotHidden(d)) continue;
          const dNoSpace = getElText(d).replace(/\\s+/g, '').toLowerCase();
          if (dNoSpace && (dNoSpace === elNoSpace || (elNoSpace.includes(dNoSpace) && dNoSpace.length / elNoSpace.length >= 0.85))) {
            return true;
          }
        }
      }
      if (!CONTAINER_TAG_RE.test(tag)) return false;
      const isListContainer = /^(ul|ol|menu|nav)$/.test(tag);
      const counted = [];
      let textDescCount = 0;
      let descTextLen = 0;
      for (const d of allDesc) {
        if (counted.some((prev) => prev.contains(d))) continue;
        const dTag = safeTag(d);
        if (!dTag || dTag === 'script' || dTag === 'style' || dTag === 'noscript' || dTag === 'template') continue;
        const dcs = getComputedStyle(d);
        const hasOwnInteractive =
          isNativeOrAriaInteractive(d, dTag, false) ||
          typeof d.onclick === 'function' ||
          d.hasAttribute('onclick') ||
          d.isContentEditable ||
          (d.hasAttribute('tabindex') && Number(d.getAttribute('tabindex')) >= 0) ||
          (dcs.cursor === 'pointer' && cs.cursor !== 'pointer') ||
          (isListContainer && dTag === 'li' && dcs.cursor === 'pointer');
        if (!hasOwnInteractive || !isNotHidden(d)) continue;
        counted.push(d);
        const dNoSpace = getElText(d).replace(/\\s+/g, '').toLowerCase();
        if (dNoSpace.length > 0) {
          textDescCount += 1;
          descTextLen += dNoSpace.length;
        }
      }
      return textDescCount >= 2 && (elNoSpace.length === 0 || descTextLen >= elNoSpace.length * 0.8);
    };
    const rectIoU = (a, b) => {
      const ix = Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x));
      const iy = Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));
      const inter = ix * iy;
      if (inter <= 0) return 0;
      const union = a.width * a.height + b.width * b.height - inter;
      return union > 0 ? inter / union : 0;
    };
    const dedupeExtraItems = () => {
      const dropped = new Set();
      for (let i = 0; i < extraRecords.length; i += 1) {
        const outer = extraRecords[i];
        if (!outer.cursorInteractive || !outer.normName || !outer.rect) continue;
        for (let j = 0; j < extraRecords.length; j += 1) {
          if (i === j) continue;
          const inner = extraRecords[j];
          if (!inner.cursorInteractive || inner.role !== outer.role || inner.normName !== outer.normName || !inner.rect) continue;
          if (outer.el.contains(inner.el) && rectIoU(outer.rect, inner.rect) >= 0.8) {
            dropped.add(outer.idx);
            break;
          }
        }
      }
      if (dropped.size === 0) return extras;
      return extras.filter((item) => !dropped.has(item.idx));
    };
    const walk = (root, parentHasPointer) => {
      let all;
      try { all = root.querySelectorAll('*'); } catch { return; }
      for (const el of all) {
        if (seen.has(el)) continue;
        seen.add(el);
        const tag = safeTag(el);
        if (!tag || tag === 'script' || tag === 'style' || tag === 'noscript' || tag === 'template') continue;
        if (tag === 'input') {
          const type = String(el.type || '').toLowerCase();
          const ac = String(el.getAttribute('autocomplete') || '').toLowerCase();
          if (type === 'password' || ac.includes('password')) passwordIndices.push(pushEl(el));
          if (type === 'file' && opts.includeCursor) {
            const label = (el.labels && el.labels[0] && clean(el.labels[0].textContent)) || el.getAttribute('aria-label') || el.getAttribute('name') || 'Upload file';
            extras.push({ idx: pushEl(el), role: 'file_input', name: label.slice(0, 80), hiddenInput: !isVisible(el) });
          }
        }
        if (opts.urls && tag === 'a' && el.href) urls[pushEl(el)] = String(el.href);
        const cs = getComputedStyle(el);
        const invisible = cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0;
        if (invisible) {
          if (tag !== 'input' || String(el.type || '').toLowerCase() !== 'file') {
            if (clean(el.textContent).length > 0 && el.children.length === 0) hiddenGhostIndices.push(pushEl(el));
          }
          if (el.shadowRoot) walk(el.shadowRoot, false);
          if (tag === 'iframe') { try { if (el.contentDocument) walk(el.contentDocument, false); } catch {} }
          continue;
        }
        if (viewportBands && isInteractiveEl(el, tag)) {
          const r = el.getBoundingClientRect();
          const inModal = Boolean(el.closest('dialog[open], [role="dialog"], [role="alertdialog"], [aria-modal="true"]'));
          const bandIdx = pushEl(el);
          if (inModal || (r.bottom >= -120 && r.top <= vh + 120 && r.right >= -120 && r.left <= vw + 120)) viewportBands.inside.push(bandIdx);
          else if (r.bottom < -120) viewportBands.above.push(bandIdx);
          else viewportBands.below.push(bandIdx);
        }
        const hasPointer = cs.cursor === 'pointer';
        if (opts.includeCursor && extras.length < 120) {
          const isNative = (tag === 'a' && el.hasAttribute('href')) || /^(button|input|select|textarea|summary|label|option)$/.test(tag);
          const role = (el.getAttribute('role') || '').toLowerCase();
          const hasAriaInteractive = /^(button|link|textbox|checkbox|radio|combobox|menuitem|tab|switch|slider|searchbox|option|treeitem|listbox|gridcell)$/.test(role);
          if (!isNative && !hasAriaInteractive) {
            const r = el.getBoundingClientRect();
            const reasonableSize = r.width >= 8 && r.height >= 8 && r.width * r.height < vw * vh * 0.45;
            const clsStr = typeof el.className === 'string' ? el.className : '';
            const isDraggable = el.getAttribute('draggable') === 'true' || /\\bui-draggable\\b/.test(clsStr);
            const isDroppable = typeof el.ondrop === 'function' || el.hasAttribute('ondrop') || /\\bui-droppable\\b/.test(clsStr);
            const hasIconMedia = Boolean(cs.backgroundImage && cs.backgroundImage !== 'none') || /url\\(/i.test(cs.content || '') || Boolean(el.querySelector && el.querySelector('svg, img, i'));
            const isSmallIconControl = hasPointer && hasIconMedia && r.width <= 48 && r.height <= 48;
            const explicitInteractive =
              typeof el.onclick === 'function' || el.hasAttribute('onclick') ||
              typeof el.onmouseenter === 'function' || el.hasAttribute('onmouseenter') ||
              typeof el.onmouseover === 'function' || el.hasAttribute('onmouseover') ||
              el.isContentEditable || isDraggable || isDroppable ||
              (el.hasAttribute('tabindex') && Number(el.getAttribute('tabindex')) >= 0);
            if (reasonableSize && (explicitInteractive || isSmallIconControl || (hasPointer && !parentHasPointer))) {
              const text = clean(el.getAttribute('aria-label') || el.getAttribute('title') || el.innerText || el.textContent).slice(0, 80);
              const iconFallback = !text && hasPointer && hasIconMedia
                ? el.id ? '#' + el.id : clsStr.trim().split(/\\s+/).filter((c) => c && !/^(clicked|active|selected|hover|focus|icon|fa)$/i.test(c)).slice(0, 2).join('.')
                : '';
              if ((text || iconFallback || explicitInteractive) && !isCompositeContainerOrWrapper(el, tag, cs, text)) {
                const idx = pushEl(el);
                const idFallback = (isDraggable || isDroppable) && el.id ? '#' + el.id : '';
                const extraRole = el.isContentEditable ? 'textbox' : isDraggable ? 'draggable' : isDroppable ? 'droppable' : 'clickable';
                const finalName = text || iconFallback || idFallback || tag;
                const rect = { x: r.x, y: r.y, width: r.width, height: r.height };
                extras.push({ idx, role: extraRole, name: finalName, cursorInteractive: true });
                extraRecords.push({ idx, el, role: extraRole, normName: clean(finalName).toLowerCase(), rect, cursorInteractive: true });
                if (opts.boxes) boxes[idx] = { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) };
              }
            }
          }
        }
        if (el.shadowRoot) walk(el.shadowRoot, hasPointer);
        if (tag === 'iframe') { try { if (el.contentDocument) walk(el.contentDocument, false); } catch {} }
      }
    };
    walk(document, false);
    const finalExtras = dedupeExtraItems();
    return {
      elements: collected,
      meta: JSON.stringify({ passwordIndices, hiddenGhostIndices, urls, extras: finalExtras, boxes, viewport, viewportBands }),
    };
  })()`;
}

async function createAugmentWorld(
  ctx: PageContext,
  sessionId: string | undefined,
  frameId: string | undefined,
): Promise<number | undefined> {
  try {
    const tree = await ctx.sendOn<{ frameTree?: { frame?: { id?: string } } }>(sessionId, 'Page.getFrameTree');
    const fid = frameId ?? tree?.frameTree?.frame?.id;
    if (!fid) return undefined;
    const world = await ctx.sendOn<{ executionContextId?: number }>(sessionId, 'Page.createIsolatedWorld', {
      frameId: fid,
      worldName: 'warren-augment',
    });
    return world?.executionContextId;
  } catch (err) {
    ignoreExpectedCleanupError(err, 'cdp-node-gone', { context: 'browser:augment:createWorld' });
    return undefined;
  }
}

async function readAugmentBundle(
  ctx: PageContext,
  sessionId: string | undefined,
  bundleObjectId: string,
): Promise<{ data: DomAugmentResult | null; elementsObjectId?: string }> {
  let data: DomAugmentResult | null = null;
  let elementsObjectId: string | undefined;
  try {
    const bundleProps = await ctx
      .sendOn<{ result?: Array<{ name: string; value?: { value?: unknown; objectId?: string } }> }>(
        sessionId,
        'Runtime.getProperties',
        { objectId: bundleObjectId, ownProperties: true },
      )
      .catch((err: unknown) => {
        ignoreExpectedCleanupError(err, 'cdp-node-gone', { context: 'browser:augment:bundleProps' });
        return null;
      });
    for (const prop of bundleProps?.result ?? []) {
      if (prop.name === 'meta' && typeof prop.value?.value === 'string') {
        try {
          data = JSON.parse(prop.value.value) as DomAugmentResult;
        } catch (err) {
          console.warn('[browser:augment] invalid meta JSON:', err);
          data = null;
        }
      } else if (prop.name === 'elements' && prop.value?.objectId) {
        elementsObjectId = prop.value.objectId;
      }
    }
  } finally {
    await ctx
      .sendOn(sessionId, 'Runtime.releaseObject', { objectId: bundleObjectId })
      .catch((err: unknown) =>
        ignoreExpectedCleanupError(err, 'cdp-node-gone', { context: 'browser:augment:releaseBundle' }),
      );
  }
  return { data, elementsObjectId };
}

function collectNeededIndices(data: DomAugmentResult): Set<number> {
  const needed = new Set<number>([
    ...data.passwordIndices,
    ...data.hiddenGhostIndices,
    ...Object.keys(data.urls).map(Number),
    ...data.extras.map((e) => e.idx),
  ]);
  if (data.viewportBands) {
    for (const idx of data.viewportBands.above) needed.add(idx);
    for (const idx of data.viewportBands.inside) needed.add(idx);
    for (const idx of data.viewportBands.below) needed.add(idx);
  }
  return needed;
}

async function resolveElementBackends(
  ctx: PageContext,
  sessionId: string | undefined,
  elementsObjectId: string,
  neededIndices: Set<number>,
): Promise<Map<number, number>> {
  const indexToBackend = new Map<number, number>();
  const elementEntries: Array<{ idx: number; objectId: string; needed: boolean }> = [];
  try {
    const elProps = await ctx
      .sendOn<{ result?: Array<{ name: string; value?: { objectId?: string } }> }>(sessionId, 'Runtime.getProperties', {
        objectId: elementsObjectId,
        ownProperties: true,
      })
      .catch((err: unknown) => {
        ignoreExpectedCleanupError(err, 'cdp-node-gone', { context: 'browser:augment:elementProps' });
        return null;
      });
    for (const prop of elProps?.result ?? []) {
      if (!/^\d+$/.test(prop.name) || !prop.value?.objectId) continue;
      const idx = Number(prop.name);
      elementEntries.push({ idx, objectId: prop.value.objectId, needed: neededIndices.has(idx) });
    }
  } finally {
    await ctx
      .sendOn(sessionId, 'Runtime.releaseObject', { objectId: elementsObjectId })
      .catch((err: unknown) =>
        ignoreExpectedCleanupError(err, 'cdp-node-gone', { context: 'browser:augment:releaseElements' }),
      );
  }

  // 有界并发（16）批量解析 backendNodeId 并释放远程句柄，彻底消除 N+1 串行 CDP 往返
  const CONCURRENCY = 16;
  let cursor = 0;
  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, Math.max(1, elementEntries.length)) }, async () => {
      while (true) {
        const pos = cursor;
        cursor += 1;
        if (pos >= elementEntries.length) break;
        const entry = elementEntries[pos]!;
        try {
          if (!entry.needed) continue;
          const desc = await ctx
            .sendOn<{ node?: { backendNodeId?: number } }>(sessionId, 'DOM.describeNode', {
              objectId: entry.objectId,
            })
            .catch((err: unknown) => {
              ignoreExpectedCleanupError(err, 'cdp-node-gone', { context: 'browser:augment:describeElement' });
              return null;
            });
          if (typeof desc?.node?.backendNodeId === 'number') {
            indexToBackend.set(entry.idx, desc.node.backendNodeId);
          }
        } finally {
          await ctx
            .sendOn(sessionId, 'Runtime.releaseObject', { objectId: entry.objectId })
            .catch((err: unknown) =>
              ignoreExpectedCleanupError(err, 'cdp-node-gone', { context: 'browser:augment:releaseElement' }),
            );
        }
      }
    }),
  );
  return indexToBackend;
}

function mapIndicesToSet(indices: readonly number[] | undefined, map: Map<number, number>): Set<number> {
  const out = new Set<number>();
  if (!indices) return out;
  for (const idx of indices) {
    const bid = map.get(idx);
    if (bid !== undefined) out.add(bid);
  }
  return out;
}

function applyDomAugmentToNodes(
  nodes: AxNode[],
  data: DomAugmentResult,
  indexToBackend: Map<number, number>,
  options: AugmentFrameOptions,
): { nodes: AxNode[]; viewport?: ViewportMetrics } {
  const passwordIds = mapIndicesToSet(data.passwordIndices, indexToBackend);
  const ghostIds = mapIndicesToSet(data.hiddenGhostIndices, indexToBackend);
  const aboveIds = mapIndicesToSet(data.viewportBands?.above, indexToBackend);
  const insideIds = mapIndicesToSet(data.viewportBands?.inside, indexToBackend);
  const belowIds = mapIndicesToSet(data.viewportBands?.below, indexToBackend);
  const urlByBackend = new Map<number, string>();
  for (const [idxStr, href] of Object.entries(data.urls)) {
    const bid = indexToBackend.get(Number(idxStr));
    if (bid !== undefined) urlByBackend.set(bid, href);
  }

  const existingBackendIds = new Set<number>();
  const filtered: AxNode[] = [];
  let omittedAbove = 0;
  let omittedBelow = 0;

  for (const node of nodes) {
    const bid = node.backendNodeId;
    const sameSession = (sessionOfAxNode(node) ?? undefined) === options.sessionId;
    if (sameSession && typeof bid === 'number') {
      if (ghostIds.has(bid) && !node.hiddenInput) continue;
      existingBackendIds.add(bid);
      if (passwordIds.has(bid)) {
        node.sensitive = true;
        node.value = '••••••••';
      }
      const href = urlByBackend.get(bid);
      if (href && /^link$/i.test(node.role)) node.url = href;
      if (options.viewportFilter && !node.hiddenInput) {
        if (aboveIds.has(bid)) {
          omittedAbove += 1;
          continue;
        }
        if (belowIds.has(bid)) {
          omittedBelow += 1;
          continue;
        }
        if (insideIds.has(bid)) node.inViewport = true;
      }
    }
    filtered.push(node);
  }

  for (const extra of data.extras) {
    const bid = indexToBackend.get(extra.idx);
    if (bid === undefined || existingBackendIds.has(bid)) continue;
    if (options.viewportFilter && !extra.hiddenInput) {
      if (aboveIds.has(bid)) {
        omittedAbove += 1;
        continue;
      }
      if (belowIds.has(bid)) {
        omittedBelow += 1;
        continue;
      }
    }
    existingBackendIds.add(bid);
    const extraNode: AxNode = {
      role: extra.role,
      name: extra.name,
      backendNodeId: bid,
      depth: 0,
      loaderId: options.loaderId,
      ...(options.frameId ? { frameId: options.frameId } : {}),
      ...(extra.cursorInteractive ? { cursorInteractive: true } : {}),
      ...(extra.hiddenInput ? { hiddenInput: true } : {}),
      ...(insideIds.has(bid) ? { inViewport: true } : {}),
      ...(data.boxes?.[extra.idx] ? { box: data.boxes[extra.idx] } : {}),
    };
    tagAxNodeSession(extraNode, options.sessionId);
    filtered.push(extraNode);
  }

  const viewport = data.viewport
    ? {
        ...data.viewport,
        ...(omittedAbove > 0 ? { omittedAbove } : {}),
        ...(omittedBelow > 0 ? { omittedBelow } : {}),
      }
    : undefined;
  return { nodes: filtered, viewport };
}

/**
 * 隔离世界 DOM 补盲与隐私加固（支持主会话 + 同源 contentDocument iframe + OOPIF 子会话）：
 * 1. 标记所有密码框（`type="password"` / `autocomplete*="password"`）做固定宽度 `"••••••••"` 脱敏；
 * 2. 识别 `opacity: 0` / `visibility: hidden` 幽灵元素（保留 `input[type=file]`）；
 * 3. 可选解析 `a[href]` 真实 URL（`-u`）；
 * 4. 可选扫描 `cursor: pointer`（父已 pointer 时去重）、`onclick`、`tabindex>=0`、`[contenteditable]`
 *    与隐藏 `<input type="file">`，把 AX 树漏掉的可交互元素救回快照。
 */
export async function augmentFrameWithDom(
  ctx: PageContext,
  nodes: AxNode[],
  options: AugmentFrameOptions,
): Promise<{ nodes: AxNode[]; viewport?: ViewportMetrics }> {
  if (ctx.wc.isDestroyed()) return { nodes };
  // 在隔离世界扫描页面，绝不污染主世界 window
  const contextId = await createAugmentWorld(ctx, options.sessionId, options.frameId);
  if (!contextId) return { nodes };
  try {
    const raw = await ctx.sendOn<{ result?: { objectId?: string } }>(options.sessionId, 'Runtime.evaluate', {
      contextId,
      returnByValue: false,
      expression: buildAugmentExpression(options),
    });
    const bundleObjectId = raw?.result?.objectId;
    if (!bundleObjectId) return { nodes };
    const { data, elementsObjectId } = await readAugmentBundle(ctx, options.sessionId, bundleObjectId);
    if (!data) {
      if (elementsObjectId) {
        await ctx
          .sendOn(options.sessionId, 'Runtime.releaseObject', { objectId: elementsObjectId })
          .catch((err: unknown) =>
            ignoreExpectedCleanupError(err, 'cdp-node-gone', { context: 'browser:augment:releaseElementsNoData' }),
          );
      }
      return { nodes };
    }
    const indexToBackend = elementsObjectId
      ? await resolveElementBackends(ctx, options.sessionId, elementsObjectId, collectNeededIndices(data))
      : new Map<number, number>();
    return applyDomAugmentToNodes(nodes, data, indexToBackend, options);
  } catch (err) {
    ignoreExpectedCleanupError(err, 'cdp-node-gone', { context: 'browser:augment:frame' });
    return { nodes };
  }
}
