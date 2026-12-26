/**
 * 观察：混合 DOM 补盲（密码定宽脱敏 / 幽灵文本过滤 / cursor:pointer 与隐藏控件救回 / `-u` 链接解析）
 * 与稳定自愈 `@N` 引用分配。
 *
 * **只有 `assignRefs()` 会往 `RefTable` 注册 ref。** 别的模块要读 AX 树一律走 `ax-tree.ts#readAxNodes()`。
 */
import type { AxNode, SnapshotOptions, ViewportMetrics } from '../../shared/types.ts';
import { ignoreExpectedCleanupError } from '../../shared/expected-error.ts';
import type { AxFrame, PageContext } from './ctx.ts';
import { buildHierarchicalAxNodes, readAxFrames, sessionOfAxNode } from './ax-tree.ts';
import { richErr } from './errors.ts';
import { boxRect } from './locator.ts';
import { INTERACTIVE_ROLE_RE, isActionableRole } from './roles.ts';
import { augmentFrameWithDom } from './snapshot-dom-augment.ts';

/** 以某个 backendId 为根，在它所属的那个 frame 里按 childIds 收子树。 */
function collectSubtree(nodes: Array<Record<string, unknown>>, rootBackendId: number): Set<number> {
  const byNodeId = new Map<string, Record<string, unknown>>();
  for (const n of nodes) {
    if (n.nodeId !== undefined && n.nodeId !== null) byNodeId.set(String(n.nodeId), n);
  }
  let rootNodeId: string | null = null;
  for (const [id, n] of byNodeId) {
    if (n.backendDOMNodeId === rootBackendId) {
      rootNodeId = id;
      break;
    }
  }
  const out = new Set<number>();
  if (rootNodeId === null) return out;
  const queue = [rootNodeId];
  while (queue.length > 0) {
    const id = queue.pop()!;
    const node = byNodeId.get(id);
    const b = node?.backendDOMNodeId;
    if (typeof b === 'number') out.add(b);
    const kids = node?.childIds as unknown[] | undefined;
    if (Array.isArray(kids)) queue.push(...kids.map(String));
  }
  return out;
}

async function resolveSubtreeFilter(
  ctx: PageContext,
  frames: readonly AxFrame[],
  rootRef: string | undefined,
): Promise<{ onlyFrame: string; allowed: Set<number> | null }> {
  if (!rootRef) throw richErr('BAD_REQUEST', 'subtree 需要 root（snapshot ref）');
  const { backendId } = ctx.refs.resolve(rootRef);
  let ownerFrame: string | undefined;
  let rootNode: Record<string, unknown> | undefined;
  for (const frame of frames) {
    rootNode = frame.nodes.find((node) => node.backendDOMNodeId === backendId);
    if (rootNode) {
      ownerFrame = frame.frameId;
      break;
    }
  }
  if (!ownerFrame) throw richErr('TARGET_NOT_FOUND', `subtree root 不在当前 AX 树里: ${rootRef}`);
  const role = String((rootNode?.role as { value?: string } | undefined)?.value ?? '');
  if (/^iframe$/i.test(role)) {
    const desc = await ctx
      .send<{ node: { frameId?: string } }>('DOM.describeNode', { backendNodeId: backendId })
      .catch((err: unknown) => {
        ignoreExpectedCleanupError(err, 'cdp-node-gone', { context: 'browser:snapshot:subtreeIframe' });
        return null;
      });
    const childFrame = desc?.node?.frameId;
    if (childFrame && frames.some((frame) => frame.frameId === childFrame)) {
      return { onlyFrame: childFrame, allowed: null };
    }
    return { onlyFrame: ownerFrame, allowed: null };
  }
  const ownerNodes = frames.find((frame) => frame.frameId === ownerFrame)?.nodes ?? [];
  return { onlyFrame: ownerFrame, allowed: collectSubtree(ownerNodes, backendId) };
}

async function resolveSelectorFilter(
  ctx: PageContext,
  frames: readonly AxFrame[],
  selector: string,
): Promise<Set<number>> {
  const evaluated = await ctx
    .send<{ result: { objectId?: string } }>('Runtime.evaluate', {
      expression: `document.querySelector(${JSON.stringify(selector)})`,
      returnByValue: false,
    })
    .catch((err: unknown) => {
      ignoreExpectedCleanupError(err, 'cdp-node-gone', { context: 'browser:snapshot:selectorEval' });
      return null;
    });
  const objectId = evaluated?.result?.objectId;
  if (!objectId) return new Set();
  const described = await ctx
    .send<{ node?: { backendNodeId?: number } }>('DOM.describeNode', { objectId })
    .catch((err: unknown) => {
      ignoreExpectedCleanupError(err, 'cdp-node-gone', { context: 'browser:snapshot:selectorDescribe' });
      return null;
    });
  await ctx
    .send('Runtime.releaseObject', { objectId })
    .catch((err: unknown) =>
      ignoreExpectedCleanupError(err, 'cdp-node-gone', { context: 'browser:snapshot:selectorRelease' }),
    );
  const rootBackendId = described?.node?.backendNodeId;
  if (!rootBackendId) return new Set();
  const main = frames.find((frame) => !frame.sessionId);
  return collectSubtree(main?.nodes ?? [], rootBackendId);
}

function collectFrameAxNodes(
  frames: readonly AxFrame[],
  onlyFrame: string | undefined,
  allowed: Set<number> | null,
  selectorAllowed: Set<number> | null,
  roles: Set<string> | null,
  options: SnapshotOptions,
  limit: number,
): AxNode[] {
  const out: AxNode[] = [];
  for (const frame of frames) {
    if (onlyFrame && frame.frameId !== onlyFrame) continue;
    const remaining = limit - out.length;
    if (remaining <= 0) break;
    const built = buildHierarchicalAxNodes(frame.nodes, frame, frames.length > 1, remaining * 2);
    for (const node of built) {
      const backendId = node.backendNodeId;
      if (allowed && !(typeof backendId === 'number' && allowed.has(backendId))) continue;
      if (selectorAllowed && !(typeof backendId === 'number' && selectorAllowed.has(backendId))) continue;
      if (options.maxDepth !== undefined && (node.depth ?? 0) > options.maxDepth) continue;
      if (options.interactiveOnly && !INTERACTIVE_ROLE_RE.test(node.role)) continue;
      if (roles && !roles.has(node.role.toLowerCase())) continue;
      out.push(node);
      if (out.length >= limit) break;
    }
    if (out.length >= limit) break;
  }
  return out;
}

async function augmentAllFrames(
  ctx: PageContext,
  frames: readonly AxFrame[],
  initialNodes: AxNode[],
  onlyFrame: string | undefined,
  options: SnapshotOptions,
  scope: SnapshotOptions['scope'],
): Promise<{ nodes: AxNode[]; viewport?: ViewportMetrics }> {
  const augmentOpts = {
    urls: options.urls,
    includeCursor: options.includeCursor ?? Boolean(options.interactiveOnly),
    boxes: options.boxes,
    viewportFilter: scope === 'viewport',
  };
  let nodes = initialNodes;
  let viewport: ViewportMetrics | undefined;
  const mainFrame = frames.find((f) => !f.sessionId);
  if (!onlyFrame || (mainFrame && onlyFrame === mainFrame.frameId)) {
    const aug = await augmentFrameWithDom(ctx, nodes, {
      ...augmentOpts,
      frameId: mainFrame?.frameId,
      loaderId: mainFrame?.loaderId,
    });
    nodes = aug.nodes;
    viewport = aug.viewport;
  }
  for (const childFrame of frames) {
    if (!childFrame.sessionId || (onlyFrame && onlyFrame !== childFrame.frameId)) continue;
    const aug = await augmentFrameWithDom(ctx, nodes, {
      ...augmentOpts,
      frameId: childFrame.frameId,
      loaderId: childFrame.loaderId,
      sessionId: childFrame.sessionId,
    });
    nodes = aug.nodes;
  }
  return { nodes, viewport };
}

async function fillMissingBoxes(ctx: PageContext, frames: readonly AxFrame[], nodes: AxNode[]): Promise<void> {
  const needBox = nodes.filter((n) => !n.box && n.backendNodeId && isActionableRole(n.role));
  let cursor = 0;
  await Promise.all(
    Array.from({ length: Math.min(16, Math.max(1, needBox.length)) }, async () => {
      while (true) {
        const pos = cursor;
        cursor += 1;
        if (pos >= needBox.length) break;
        const n = needBox[pos]!;
        const sessionId = sessionOfAxNode(n) ?? frames.find((f) => f.frameId === n.frameId)?.sessionId;
        const rect = await boxRect(ctx, n.backendNodeId!, sessionId).catch((err: unknown) => {
          ignoreExpectedCleanupError(err, 'cdp-node-gone', { context: 'browser:snapshot:boxRect' });
          return null;
        });
        if (rect) {
          n.box = {
            x: Math.round(rect.x),
            y: Math.round(rect.y),
            width: Math.round(rect.width),
            height: Math.round(rect.height),
          };
        }
      }
    }),
  );
}

export async function snapshotWithMeta(
  ctx: PageContext,
  options: SnapshotOptions & { limit?: number; interestingOnly?: boolean } = {},
): Promise<{ nodes: AxNode[]; viewport?: ViewportMetrics }> {
  // 默认保持 full_page 兼容 + 附带视口滚动进度；显式传 `scope: 'viewport'` 时开启真视口过滤
  const scope = options.scope ?? 'full_page';
  const limit = options.limit ?? (scope === 'viewport' ? 600 : 2000);
  const frames = await readAxFrames(ctx);
  let onlyFrame: string | undefined = options.frame ?? ctx.activeFrameId?.();
  if (!options.frame && onlyFrame && !frames.some((f) => f.frameId === onlyFrame)) {
    ctx.clearActiveFrame?.(onlyFrame);
    onlyFrame = undefined;
  }
  let allowed: Set<number> | null = null;

  if (scope === 'subtree') {
    const resolved = await resolveSubtreeFilter(ctx, frames, options.root);
    onlyFrame = resolved.onlyFrame;
    allowed = resolved.allowed;
  }

  const roles = Array.isArray(options.roles) ? new Set(options.roles.map((role) => role.toLowerCase())) : null;
  const selectorAllowed = options.selector ? await resolveSelectorFilter(ctx, frames, options.selector) : null;
  const initialNodes = collectFrameAxNodes(frames, onlyFrame, allowed, selectorAllowed, roles, options, limit);
  const augmented = await augmentAllFrames(ctx, frames, initialNodes, onlyFrame, options, scope);
  let out = augmented.nodes;
  if (options.interactiveOnly) {
    out = out.filter((n) => INTERACTIVE_ROLE_RE.test(n.role) || n.cursorInteractive || n.hiddenInput);
  }
  if (roles) out = out.filter((n) => roles.has(n.role.toLowerCase()));
  if (options.boxes) await fillMissingBoxes(ctx, frames, out);
  for (const n of out) {
    if (options.includeStableLocator) n.locator = stableLocator(n);
    if (options.includeActionMarks) n.actions = actionMarks(n.role);
  }
  return { nodes: out.slice(0, limit), ...(augmented.viewport ? { viewport: augmented.viewport } : {}) };
}

export async function snapshot(
  ctx: PageContext,
  options: SnapshotOptions & { limit?: number; interestingOnly?: boolean } = {},
): Promise<AxNode[]> {
  return (await snapshotWithMeta(ctx, options)).nodes;
}

/**
 * 给一批节点分配跨快照稳定的 `@N` 并绑定 per-frame `loaderId` 写进 ref 表。
 * **只有 agent 的 `browser.snapshot` / `batch` 调它。**
 */
export function assignRefs(ctx: PageContext, nodes: AxNode[], options: { includeStableLocator?: boolean } = {}): void {
  const frameLoaders = new Map<string, string>();
  for (const n of nodes) {
    if (n.frameId && n.loaderId) frameLoaders.set(n.frameId, n.loaderId);
  }
  const assigned = ctx.refs.registerStable(
    nodes.map((node) =>
      isActionableRole(node.role) || node.cursorInteractive || node.hiddenInput
        ? {
            backendId: node.backendNodeId,
            frameId: node.frameId,
            loaderId: node.loaderId,
            sessionId: sessionOfAxNode(node),
            role: node.role,
            name: node.name,
            ...(node.containerScope ? { containerScope: node.containerScope } : {}),
          }
        : undefined,
    ),
    frameLoaders,
  );
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i]!;
    const hit = assigned[i];
    if (hit) {
      node.ref = hit.ref;
      if (hit.isNew) node.isNew = true;
    }
    if (options.includeStableLocator) node.locator = stableLocator(node);
  }
}

function stableLocator(n: AxNode): string | undefined {
  if (n.name && /button|link|textbox|checkbox|radio|combobox|menuitem|tab|switch|treeitem/i.test(n.role)) {
    return `loc=role:${n.role.toLowerCase()}[name="${n.name.slice(0, 60).replace(/"/g, '\\"')}"]`;
  }
  if (n.ref) return n.ref;
  return undefined;
}

function actionMarks(role: string): Array<'click' | 'fill' | 'select' | 'focus'> {
  const r = role.toLowerCase();
  if (
    /button|link|menuitem|tab|switch|checkbox|radio|slider|treeitem|clickable|draggable|droppable|disclosuretriangle/i.test(
      r,
    )
  ) {
    return ['click', 'focus'];
  }
  if (/textbox|searchbox|combobox/i.test(r)) return ['fill', 'focus'];
  if (/listbox|combobox/i.test(r)) return ['select', 'focus'];
  return ['focus'];
}
