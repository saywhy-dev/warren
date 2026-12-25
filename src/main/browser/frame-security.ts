/**
 * 权威帧安全元数据与 sandbox 祖先链判定（零运行时 `import 'electron'`）。
 *
 * 供 `session.ts`、`login-fields.ts`、`fill-secret.ts` 与 `form-actions.ts` 共用，
 * 覆盖：同源子帧节点级 `win.frameElement` 祖先链检查、多层嵌套跨源 OOPIF `DOM.getFrameOwner`
 * 父会话递归回溯、实时 `securityOrigin` / `loaderId` 与 fail-closed `ownerChainVerified`。
 */
import type { PageContext } from './ctx.ts';
import { evalOnNode } from './page-helpers.ts';

interface CdpFrameNode {
  id?: string;
  parentId?: string;
  url?: string;
  securityOrigin?: string;
  loaderId?: string;
}

export interface CdpFrameTree {
  frame?: CdpFrameNode;
  childFrames?: CdpFrameTree[];
}

export interface AuthoritativeFrameInfo {
  frameId: string;
  url: string;
  securityOrigin: string;
  loaderId: string;
  isSandboxed: boolean;
  isSubframe: boolean;
  /** 子帧 owner 链是否已完整核验至主会话根帧（未证实安全性时调用方须 fail-closed）。 */
  ownerChainVerified: boolean;
}

export interface FrameChainCheckResult {
  sandboxed: boolean;
  verified: boolean;
}

export interface FrameSessionBridge {
  sendOn: <T = unknown>(sessionId: string | undefined, method: string, params?: Record<string, unknown>) => Promise<T>;
  childSessions: () => ReadonlyArray<{
    sessionId: string;
    frameId?: string;
    isSandboxed?: boolean;
  }>;
}

/** 判定 CDP 返回的 `securityOrigin` 是否为 sandboxed/opaque origin（`'null'` 或 `'://'`）。 */
export function isOpaqueSecurityOrigin(origin: string | undefined): boolean {
  if (typeof origin !== 'string') return false;
  const trimmed = origin.trim();
  return trimmed === 'null' || trimmed === '://';
}

/** 将 CDP `securityOrigin` 与 `url` 归一为完整 `origin`（`scheme://host[:port]` 或 `'null'`）。 */
export function normalizeFrameOrigin(securityOrigin?: string, url?: string): string {
  const raw = typeof securityOrigin === 'string' ? securityOrigin.trim() : '';
  if (raw === 'null' || raw === '://') return 'null';
  if (raw && raw !== 'null') {
    if (URL.canParse(raw)) {
      const parsed = new URL(raw);
      return parsed.origin === 'null' ? 'null' : parsed.origin;
    }
    return raw;
  }
  if (typeof url === 'string' && URL.canParse(url)) {
    const parsed = new URL(url);
    return parsed.origin === 'null' ? 'null' : parsed.origin;
  }
  return '';
}

/** 检查 CDP `DOM.describeNode` 返回的扁平 `attributes` 数组中是否含有 `sandbox` 属性。 */
function hasSandboxAttr(attributes: unknown): boolean {
  if (!Array.isArray(attributes)) return false;
  for (let i = 0; i < attributes.length; i += 2) {
    const name = attributes[i];
    if (typeof name === 'string' && name.toLowerCase() === 'sandbox') return true;
  }
  return false;
}

export function sandboxDeniedError(
  message = 'SANDBOX_FRAME_DENIED: 禁止向 sandbox iframe 填充凭据',
): Error & { code: 'SANDBOX_FRAME_DENIED' } {
  return Object.assign(new Error(message), { code: 'SANDBOX_FRAME_DENIED' as const });
}

interface FlatFrameEntry {
  frame: CdpFrameNode;
  chainIds: string[];
}

function findFrameInTree(
  tree: CdpFrameTree | undefined,
  targetId: string,
  ancestors: string[] = [],
): FlatFrameEntry | null {
  if (!tree?.frame) return null;
  const id = tree.frame.id ?? '';
  const chainIds = id ? [...ancestors, id] : [...ancestors];
  if (id === targetId) return { frame: tree.frame, chainIds };
  for (const child of tree.childFrames ?? []) {
    const hit = findFrameInTree(child, targetId, chainIds);
    if (hit) return hit;
  }
  return null;
}

/** 收集帧树中某个帧及其全部祖先帧的 `frameId` 列表（根帧除外）。 */
function collectFrameAncestorIds(tree: CdpFrameTree | undefined, targetFrameId: string): string[] {
  if (!targetFrameId) return [];
  const rootId = tree?.frame?.id;
  const found = findFrameInTree(tree, targetFrameId);
  if (!found) return rootId && targetFrameId !== rootId ? [targetFrameId] : [];
  return found.chainIds.filter((id) => id && id !== rootId);
}

/** 在目标节点所属渲染进程内向上遍历同源 `win.frameElement` 检查 `sandbox` 属性（S2-P0-1）。 */
export async function isNodeInSandboxedFrame(
  ctx: PageContext,
  nodeId: number,
  sessionId?: string,
): Promise<boolean | null> {
  try {
    const result = await evalOnNode(
      ctx,
      nodeId,
      `(el) => {
        let win = el?.ownerDocument?.defaultView || null;
        for (let depth = 0; win && depth < 16; depth += 1) {
          let fe = null;
          try {
            fe = win.frameElement;
          } catch {
            break;
          }
          if (fe && typeof fe.hasAttribute === 'function' && fe.hasAttribute('sandbox')) {
            return true;
          }
          if (!win.parent || win.parent === win) break;
          win = win.parent;
        }
        return false;
      }`,
      sessionId,
    );
    return typeof result === 'boolean' ? result : null;
  } catch (err) {
    console.warn(
      '[browser:frameSecurity] node sandbox probe failed:',
      err instanceof Error ? err.message : String(err),
    );
    return null;
  }
}

/** 获取指定 `backendNodeId` 真实所属 `frameId`（覆盖主会话内嵌套同源 iframe）。 */
export async function resolveNodeFrameId(
  ctx: PageContext,
  backendNodeId: number,
  sessionId?: string,
): Promise<string | undefined> {
  try {
    const desc = await ctx.sendOn<{ node?: { frameId?: string } }>(sessionId, 'DOM.describeNode', { backendNodeId });
    if (typeof desc?.node?.frameId === 'string' && desc.node.frameId) return desc.node.frameId;
  } catch (err) {
    console.warn(
      '[browser:frameSecurity] describeNode frameId failed:',
      err instanceof Error ? err.message : String(err),
    );
  }
  try {
    const info = await ctx.frameOf(backendNodeId);
    if (info && info.sessionId === sessionId) return info.frameId;
  } catch (err) {
    console.warn('[browser:frameSecurity] frameOf fallback failed:', err instanceof Error ? err.message : String(err));
  }
  return undefined;
}

async function inspectOwnerInSession(
  bridge: FrameSessionBridge,
  ownerSessionId: string | undefined,
  frameId: string,
): Promise<{ found: boolean; sandboxed: boolean }> {
  try {
    const owner = await bridge.sendOn<{ backendNodeId?: number; nodeId?: number }>(
      ownerSessionId,
      'DOM.getFrameOwner',
      {
        frameId,
      },
    );
    const descParams =
      typeof owner?.backendNodeId === 'number'
        ? { backendNodeId: owner.backendNodeId }
        : typeof owner?.nodeId === 'number'
          ? { nodeId: owner.nodeId }
          : null;
    if (!descParams) return { found: false, sandboxed: false };
    const desc = await bridge.sendOn<{ node?: { attributes?: string[] } }>(
      ownerSessionId,
      'DOM.describeNode',
      descParams,
    );
    if (!desc?.node) return { found: true, sandboxed: false };
    return { found: true, sandboxed: hasSandboxAttr(desc.node.attributes) };
  } catch (err) {
    console.warn('[browser:frameSecurity] owner check skipped:', err instanceof Error ? err.message : String(err));
    return { found: false, sandboxed: false };
  }
}

async function checkLocalFrameChain(
  bridge: FrameSessionBridge,
  sessionId: string | undefined,
  frameId: string,
  tree?: CdpFrameTree,
): Promise<{ foundAny: boolean; sandboxed: boolean; allVerified: boolean }> {
  let effectiveTree = tree;
  if (!effectiveTree) {
    try {
      const res = await bridge.sendOn<{ frameTree?: CdpFrameTree }>(sessionId, 'Page.getFrameTree');
      effectiveTree = res?.frameTree;
    } catch (err) {
      console.warn('[browser:frameSecurity] local tree unavailable:', err instanceof Error ? err.message : String(err));
      return { foundAny: false, sandboxed: false, allVerified: false };
    }
  }
  const rootId = effectiveTree?.frame?.id;
  const chain = collectFrameAncestorIds(effectiveTree, frameId).filter((id) => !rootId || id !== rootId);
  if (chain.length === 0) return { foundAny: true, sandboxed: false, allVerified: true };
  let allVerified = true;
  let foundAny = false;
  for (const id of chain) {
    const res = await inspectOwnerInSession(bridge, sessionId, id);
    if (res.sandboxed) return { foundAny: true, sandboxed: true, allVerified: true };
    if (res.found) foundAny = true;
    else allVerified = false;
  }
  return { foundAny, sandboxed: false, allVerified };
}

async function resolveOwnerSessionAndWalk(
  bridge: FrameSessionBridge,
  targetFrameId: string,
  currentSessionId: string | undefined,
  visited: Set<string>,
): Promise<FrameChainCheckResult> {
  const candidates: Array<string | undefined> = [
    undefined,
    ...bridge
      .childSessions()
      .map((c) => c.sessionId)
      .filter((sid) => sid && sid !== currentSessionId && !visited.has(sid)),
  ];

  for (const candidateSid of candidates) {
    const ownerKey = candidateSid ?? '__main__';
    if (visited.has(ownerKey)) continue;
    const check = await inspectOwnerInSession(bridge, candidateSid, targetFrameId);
    if (!check.found) continue;
    if (check.sandboxed) return { sandboxed: true, verified: true };

    visited.add(ownerKey);
    if (!candidateSid) {
      return { sandboxed: false, verified: true };
    }

    const parentChild = bridge.childSessions().find((c) => c.sessionId === candidateSid);
    if (parentChild?.isSandboxed) return { sandboxed: true, verified: true };

    // 沿父子会话继续向上核验直至主会话根帧（S1-F-03）
    const parentTreeRes = await bridge
      .sendOn<{ frameTree?: CdpFrameTree }>(candidateSid, 'Page.getFrameTree')
      .catch((err: unknown) => {
        console.warn(
          '[browser:frameSecurity] parent tree unavailable:',
          err instanceof Error ? err.message : String(err),
        );
        return null;
      });
    const parentRoot = parentTreeRes?.frameTree?.frame;
    if (parentRoot && isOpaqueSecurityOrigin(parentRoot.securityOrigin)) {
      return { sandboxed: true, verified: true };
    }
    const parentRootId = parentRoot?.id ?? parentChild?.frameId;
    if (!parentRootId) return { sandboxed: false, verified: false };

    const parentLocal = await checkLocalFrameChain(bridge, candidateSid, parentRootId, parentTreeRes?.frameTree);
    if (parentLocal.sandboxed) return { sandboxed: true, verified: true };

    const upper = await resolveOwnerSessionAndWalk(bridge, parentRootId, candidateSid, visited);
    if (upper.sandboxed) return { sandboxed: true, verified: true };
    return { sandboxed: false, verified: parentLocal.allVerified && upper.verified };
  }
  return { sandboxed: false, verified: false };
}

/**
 * 沿主会话与多层嵌套跨源 OOPIF 父会话链完整检查 `sandbox` 属性（S1-F-03 / S2-P0-1）。
 * 返回 `{ sandboxed, verified }`，当未能核实到主会话根帧时 `verified = false` 供调用方 fail-closed。
 */
export async function isFrameChainSandboxed(
  bridgeOrSendMain:
    FrameSessionBridge | (<T = unknown>(method: string, params?: Record<string, unknown>) => Promise<T>),
  frameId: string,
  mainTree?: CdpFrameTree,
  sessionId?: string,
  sessionTree?: CdpFrameTree,
): Promise<FrameChainCheckResult> {
  if (!frameId) return { sandboxed: false, verified: false };
  const bridge: FrameSessionBridge =
    typeof bridgeOrSendMain === 'function'
      ? {
          sendOn: (_sid, method, params = {}) => bridgeOrSendMain(method, params),
          childSessions: () => [],
        }
      : bridgeOrSendMain;

  // 1. 先检查目标所在会话内的同源祖先链
  if (sessionId) {
    const localInChild = await checkLocalFrameChain(bridge, sessionId, frameId, sessionTree);
    if (localInChild.sandboxed) return { sandboxed: true, verified: true };
    const rootId = sessionTree?.frame?.id ?? frameId;
    const visited = new Set<string>([sessionId]);
    const walkRes = await resolveOwnerSessionAndWalk(bridge, rootId, sessionId, visited);
    if (walkRes.sandboxed) return { sandboxed: true, verified: true };
    return { sandboxed: false, verified: localInChild.allVerified && walkRes.verified };
  }

  // 2. 主会话：检查主会话帧树内同源祖先链
  const localInMain = await checkLocalFrameChain(bridge, undefined, frameId, mainTree);
  if (localInMain.sandboxed) return { sandboxed: true, verified: true };
  if (localInMain.foundAny && localInMain.allVerified) {
    return { sandboxed: false, verified: true };
  }
  const visited = new Set<string>();
  const walkRes = await resolveOwnerSessionAndWalk(bridge, frameId, undefined, visited);
  if (walkRes.sandboxed) return { sandboxed: true, verified: true };
  return { sandboxed: false, verified: walkRes.verified };
}

/**
 * 实时向 CDP 目标会话查询权威帧元数据（绝不信任附着事件旧缓存）：
 * - 重新调用 `Page.getFrameTree` 获取 `securityOrigin`、`url`、`loaderId`；
 * - 结合 `isOpaqueSecurityOrigin` 与主会话/父子会话 `DOM.getFrameOwner` 祖先链检查 `isSandboxed`。
 */
export async function inspectAuthoritativeFrame(
  ctx: PageContext,
  sessionId?: string,
  preferredFrameId?: string,
): Promise<AuthoritativeFrameInfo | null> {
  let sessionTree: CdpFrameTree | undefined;
  try {
    const res = await ctx.sendOn<{ frameTree?: CdpFrameTree }>(sessionId, 'Page.getFrameTree');
    sessionTree = res?.frameTree;
  } catch (err) {
    console.warn('[browser:frameSecurity] getFrameTree failed:', err instanceof Error ? err.message : String(err));
    return null;
  }
  const rootFrame = sessionTree?.frame;
  if (!rootFrame?.id) return null;

  const targetEntry =
    preferredFrameId && preferredFrameId !== rootFrame.id ? findFrameInTree(sessionTree, preferredFrameId) : null;
  const targetFrame = targetEntry?.frame ?? rootFrame;
  const frameId = targetFrame.id ?? rootFrame.id;
  const isSubframe = Boolean(sessionId) || frameId !== rootFrame.id;
  const url = typeof targetFrame.url === 'string' ? targetFrame.url : '';
  const securityOrigin = normalizeFrameOrigin(targetFrame.securityOrigin, url);
  const loaderId = typeof targetFrame.loaderId === 'string' ? targetFrame.loaderId : '';

  let isSandboxed = isOpaqueSecurityOrigin(targetFrame.securityOrigin) || securityOrigin === 'null';
  let ownerChainVerified = !isSubframe || isSandboxed;

  if (!isSandboxed && isSubframe) {
    if (sessionId) {
      const child = ctx.childSessions().find((c) => c.sessionId === sessionId);
      if (child?.isSandboxed) {
        isSandboxed = true;
        ownerChainVerified = true;
      }
    }
    if (!isSandboxed) {
      const bridge: FrameSessionBridge = {
        sendOn: (sid, method, params = {}) => ctx.sendOn(sid, method, params),
        childSessions: () => ctx.childSessions(),
      };
      const chainRes = await isFrameChainSandboxed(
        bridge,
        frameId,
        !sessionId ? sessionTree : undefined,
        sessionId,
        sessionId ? sessionTree : undefined,
      );
      isSandboxed = chainRes.sandboxed;
      ownerChainVerified = chainRes.verified;
    }
  }

  return {
    frameId,
    url,
    securityOrigin,
    loaderId,
    isSandboxed,
    isSubframe,
    ownerChainVerified,
  };
}
