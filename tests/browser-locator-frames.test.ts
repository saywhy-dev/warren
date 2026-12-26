import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import vm from 'node:vm';
import type { WebContents } from 'electron';
import type { PageContext } from '../src/main/browser/ctx.ts';
import { evaluate } from '../src/main/browser/escape.ts';
import { invalidateAxCache, resolveLocatorTarget } from '../src/main/browser/locator.ts';
import { emptyPending } from '../src/main/browser/page-helpers.ts';
import { attachSession, onFrameDetached } from '../src/main/browser/session.ts';
import { snapshotWithMeta } from '../src/main/browser/snapshot.ts';

function makeLocatorCtx(
  wcId: number,
  activeFrame: () => string | undefined,
  sendOn: (sessionId: string | undefined, method: string, params?: Record<string, unknown>) => Promise<unknown>,
  extra: Partial<PageContext> = {},
): PageContext {
  const typedSendOn = sendOn as PageContext['sendOn'];
  return {
    wc: { id: wcId, isDestroyed: () => false } as unknown as WebContents,
    send: (method, params) => typedSendOn(undefined, method, params),
    sendOn: typedSendOn,
    childSessions: () => [],
    sendInput: async () => {},
    refs: { resolve: () => ({ backendId: 1 }), tryHeal: () => null, getMeta: () => undefined } as never,
    backendIdFor: async () => 1,
    frameOf: async () => undefined,
    downloadById: () => null,
    pending: emptyPending(),
    tabIndex: () => 0,
    lastActivityAt: () => 0,
    activeFrameId: activeFrame,
    record: () => {},
    ...extra,
  };
}

void test('locator 隔离世界缓存按 :frameId 精确失效并重试，不误清其他帧条目 (CF-P1-12)', async () => {
  const wcId = 9001;
  invalidateAxCache(wcId);
  let active = 'FRAME_A';
  let worldSeq = 10;
  let staleWorldId = 0;
  const usedContexts: number[] = [];

  const ctx = makeLocatorCtx(
    wcId,
    () => active,
    async (_sid, method, params) => {
      if (method === 'Page.createIsolatedWorld') {
        const id = ++worldSeq;
        if (params?.frameId === 'FRAME_A' && staleWorldId === 0) staleWorldId = id;
        return { executionContextId: id };
      }
      if (method === 'Runtime.evaluate') {
        const cid = Number(params?.contextId);
        usedContexts.push(cid);
        if (cid === staleWorldId && usedContexts.filter((c) => c === staleWorldId).length === 2) {
          throw new Error('Cannot find context with specified id');
        }
        return { result: { type: 'object', objectId: `arr-${cid}` } };
      }
      if (method === 'Runtime.getProperties') {
        return { result: [{ name: '0', value: { objectId: 'node-obj-1' } }] };
      }
      if (method === 'DOM.describeNode') return { node: { backendNodeId: 501 } };
      return {};
    },
  );

  // 预热 FRAME_A 与 FRAME_B
  assert.equal((await resolveLocatorTarget(ctx, { kind: 'selector', selector: '#a' })).backendNodeId, 501);
  active = 'FRAME_B';
  assert.equal((await resolveLocatorTarget(ctx, { kind: 'selector', selector: '#b' })).backendNodeId, 501);

  // FRAME_A 导航失效后应精准失效 :FRAME_A 并创建新 world，且不影响 :FRAME_B
  active = 'FRAME_A';
  assert.equal((await resolveLocatorTarget(ctx, { kind: 'selector', selector: '#a2' })).backendNodeId, 501);
  active = 'FRAME_B';
  assert.equal((await resolveLocatorTarget(ctx, { kind: 'selector', selector: '#b2' })).backendNodeId, 501);
  assert.equal(usedContexts[1], usedContexts[4], 'FRAME_B 的隔离世界缓存不应被 FRAME_A 失效误删');
  invalidateAxCache(wcId);
});

void test('backendIdForAria 严格遵守 activeFrameId 作用域，绝不越帧命中主文档 (CF-P1-13)', async () => {
  const wcId = 9002;
  invalidateAxCache(wcId);
  const ctx = makeLocatorCtx(
    wcId,
    () => 'SUB_FRAME',
    async (_sid, method, params) => {
      if (method === 'Page.getFrameTree') {
        return {
          frameTree: {
            frame: { id: 'MAIN_FRAME', url: 'http://127.0.0.1/main' },
            childFrames: [{ frame: { id: 'SUB_FRAME', url: 'http://127.0.0.1/sub' } }],
          },
        };
      }
      if (method === 'Accessibility.getFullAXTree') {
        if (params?.frameId === 'MAIN_FRAME') {
          return {
            nodes: [
              {
                nodeId: '1',
                backendDOMNodeId: 11,
                role: { value: 'button' },
                name: { value: 'MainOnly' },
              },
            ],
          };
        }
        return {
          nodes: [
            {
              nodeId: '2',
              backendDOMNodeId: 22,
              role: { value: 'button' },
              name: { value: 'SubOnly' },
            },
          ],
        };
      }
      return {};
    },
  );

  await assert.rejects(
    () => resolveLocatorTarget(ctx, { kind: 'role', role: 'button', name: 'MainOnly' }),
    (err: { code?: string }) => err.code === 'TARGET_NOT_FOUND',
  );
  const sub = await resolveLocatorTarget(ctx, { kind: 'role', role: 'button', name: 'SubOnly' });
  assert.equal(sub.backendNodeId, 22);
  invalidateAxCache(wcId);
});

void test('pierceClosedShadowSelector 限定同源子帧 contentDocument，绝不穿透主文档 (CF-P2-18)', async () => {
  const wcId = 9003;
  invalidateAxCache(wcId);
  const ctx = makeLocatorCtx(
    wcId,
    () => 'CHILD_F1',
    async (_sid, method) => {
      if (method === 'Page.createIsolatedWorld') return { executionContextId: 33 };
      if (method === 'Runtime.evaluate') return { result: { type: 'object', objectId: 'empty-arr' } };
      if (method === 'Runtime.getProperties') return { result: [] };
      if (method === 'DOM.getDocument') {
        return {
          root: {
            nodeType: 9,
            frameId: 'MAIN_F0',
            children: [
              { nodeType: 1, nodeName: 'H1', attributes: ['id', 'main-h'], backendNodeId: 10 },
              {
                nodeType: 1,
                nodeName: 'IFRAME',
                frameId: 'CHILD_F1',
                backendNodeId: 20,
                contentDocument: {
                  nodeType: 9,
                  children: [
                    {
                      nodeType: 1,
                      nodeName: 'DIV',
                      backendNodeId: 21,
                      shadowRoots: [
                        {
                          nodeType: 11,
                          children: [
                            { nodeType: 1, nodeName: 'INPUT', attributes: ['id', 'secret'], backendNodeId: 99 },
                          ],
                        },
                      ],
                    },
                  ],
                },
              },
            ],
          },
        };
      }
      return {};
    },
  );

  await assert.rejects(
    () => resolveLocatorTarget(ctx, { kind: 'selector', selector: '#main-h' }),
    (err: { code?: string }) => err.code === 'TARGET_NOT_FOUND',
  );
  const secret = await resolveLocatorTarget(ctx, { kind: 'selector', selector: '#secret' });
  assert.equal(secret.backendNodeId, 99);
  invalidateAxCache(wcId);
});

void test('脱帧时 onFrameDetached 触发通知且 XPath 不误报 BAD_SELECTOR (CF-P2-19)', async () => {
  const wcId = 9004;
  invalidateAxCache(wcId);
  let clearedFrame: string | undefined;
  const ctx = makeLocatorCtx(
    wcId,
    () => 'REMOVED_FRAME',
    async (_sid, method) => {
      if (method === 'Page.createIsolatedWorld') throw new Error('No frame with given id found');
      return {};
    },
    {
      clearActiveFrame: (fid) => {
        clearedFrame = fid;
      },
    },
  );

  await assert.rejects(
    () => resolveLocatorTarget(ctx, { kind: 'xpath', xpath: '//button[@id="main-btn"]' }),
    (err: { code?: string }) => err.code === 'FRAME_DETACHED',
  );
  assert.equal(clearedFrame, 'REMOVED_FRAME');

  const dbg = Object.assign(new EventEmitter(), {
    isAttached: () => false,
    attach: () => {},
    detach: () => {},
    sendCommand: async () => ({}),
  });
  const fakeWc = { id: 9005, isDestroyed: () => false, debugger: dbg } as unknown as WebContents;
  const detached: string[] = [];
  const unsub = onFrameDetached(fakeWc, (fid) => detached.push(fid));
  await attachSession(fakeWc);
  dbg.emit('message', {}, 'Page.frameDetached', { frameId: 'F_GONE' }, '');
  dbg.emit(
    'message',
    {},
    'Target.attachedToTarget',
    { sessionId: 'S1', targetInfo: { targetId: 'T1', type: 'iframe', url: 'https://x.test/' } },
    '',
  );
  dbg.emit('message', {}, 'Page.frameNavigated', { frame: { id: 'F_OOPIF', url: 'https://x.test/' } }, 'S1');
  dbg.emit('message', {}, 'Target.detachedFromTarget', { sessionId: 'S1' }, '');
  unsub();
  assert.deepEqual(detached, ['F_GONE', 'F_OOPIF']);
  invalidateAxCache(wcId);
});

void test('snapshotWithMeta 遇已卸载 activeFrameId 自动清理并回退主帧，避免静默空快照 (CF-P2-19)', async () => {
  const wcId = 9006;
  invalidateAxCache(wcId);
  let active: string | undefined = 'GONE_FRAME';
  const ctx = makeLocatorCtx(
    wcId,
    () => active,
    async (_sid, method) => {
      if (method === 'Page.getFrameTree') {
        return { frameTree: { frame: { id: 'MAIN_F', url: 'http://127.0.0.1/' } } };
      }
      if (method === 'Accessibility.getFullAXTree') {
        return {
          nodes: [{ nodeId: '1', backendDOMNodeId: 301, role: { value: 'button' }, name: { value: 'HomeBtn' } }],
        };
      }
      return {};
    },
    {
      clearActiveFrame: (fid) => {
        if (!fid || active === fid) active = undefined;
      },
    },
  );
  const res = await snapshotWithMeta(ctx, { interactiveOnly: true });
  assert.equal(active, undefined);
  assert.equal(
    res.nodes.some((n) => n.name === 'HomeBtn'),
    true,
  );
  invalidateAxCache(wcId);
});

void test('same-origin iframe evaluate 支持多语句/use strict/尾行注释且不受 window.__warrenArg 遮蔽 (S2-P1-01)', async () => {
  const iframeWin: Record<string, unknown> = {
    __warrenArg: 'poison',
    __arg: 'poison2',
    __res: 'poison3',
  };
  iframeWin.window = iframeWin;
  const ctx = makeLocatorCtx(
    9007,
    () => 'SAME_ORIGIN_F1',
    async (_sid, method, params) => {
      if (method === 'DOM.getFrameOwner') return { backendNodeId: 77 };
      if (method === 'DOM.resolveNode') return { object: { objectId: 'iframe-obj' } };
      if (method === 'Runtime.releaseObject') return {};
      if (method === 'Runtime.callFunctionOn') {
        if (params?.objectId === 'iframe-obj') return { result: { type: 'object', objectId: 'win-obj' } };
        const fnDecl = String(params?.functionDeclaration ?? '');
        const rawArgs = Array.isArray(params?.arguments)
          ? (params.arguments as Array<{ value: unknown }>).map((item) => item.value)
          : [];
        try {
          const val = await vm.runInNewContext(`(${fnDecl}).apply(window, __callArgs)`, {
            window: iframeWin,
            __callArgs: rawArgs,
          });
          return { result: { type: typeof val, value: val } };
        } catch (err) {
          return {
            result: { type: 'undefined' },
            exceptionDetails: { text: String(err), exception: { description: String(err) } },
          };
        }
      }
      return {};
    },
  );

  assert.equal(await evaluate(ctx, 'const a = 1; a + 2'), 3);
  assert.equal(await evaluate(ctx, "'use strict'; 1 + 1"), 2);
  assert.equal(await evaluate(ctx, '() => 7 // trailing comment'), 7);
  assert.equal(await evaluate(ctx, '(x) => x', 'real-arg'), 'real-arg');
  assert.equal(await evaluate(ctx, 'var x = 1; window.x = x; x'), 1);
  assert.equal(iframeWin.x, 1);
  assert.equal(iframeWin.__warrenArg, 'poison');
  assert.equal(iframeWin.__res, 'poison3');
  assert.equal(await evaluate(ctx, 'const a = 1; a + 2; // comment'), 3);
  assert.equal(await evaluate(ctx, 'const a = 1; const b = 2;'), null);
});

void test('runSelectorWalk 遇 isolatedContext 脱帧错误时清理 activeFrameId 并抛 FRAME_DETACHED (S2-P2-01)', async () => {
  const wcId = 9008;
  invalidateAxCache(wcId);
  let cleared: string | undefined;
  const ctx = makeLocatorCtx(
    wcId,
    () => 'DEAD_CSS_FRAME',
    async (_sid, method) => {
      if (method === 'Page.createIsolatedWorld') throw new Error('No frame with given id found');
      return {};
    },
    {
      clearActiveFrame: (fid) => {
        cleared = fid;
      },
    },
  );
  await assert.rejects(
    () => resolveLocatorTarget(ctx, { kind: 'selector', selector: '#gone' }),
    (err: { code?: string }) => err.code === 'FRAME_DETACHED',
  );
  assert.equal(cleared, 'DEAD_CSS_FRAME');
  invalidateAxCache(wcId);
});
