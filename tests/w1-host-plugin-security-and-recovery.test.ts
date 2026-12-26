import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { attachSession, childSessions, detachSession } from '../src/main/browser/session.ts';
import { fill } from '../src/main/browser/form-actions.ts';
import { fillSecretInto } from '../src/main/browser/fill-secret.ts';
import { resolveLocatorTarget } from '../src/main/browser/locator.ts';
import {
  findInvalidSecretDomain,
  isHttpDowngrade,
  isBarePublicSuffix,
  hostAllowed,
} from '../src/main/browser/policy.ts';
import {
  PluginApprovalGate,
  isHighRiskSettingEnable,
  requiresPluginApproval,
  buildApprovalRequest,
} from '../src/main/plugins/approval-gate.ts';
import { recoverDeadWhistleProxies, WHISTLE_PLUGIN_ID } from '../src/main/plugins/dead-proxy-recovery.ts';
import { createHandlers, dispatchHostCall } from '../src/main/plugins/api/index.ts';
import type { PageContext } from '../src/main/browser/ctx.ts';

function createFakeWc() {
  const dbg = new EventEmitter() as EventEmitter & {
    attached: boolean;
    isAttached: () => boolean;
    attach: () => void;
    detach: () => void;
    sendCommand: (method: string, params?: Record<string, unknown>, sessionId?: string) => Promise<unknown>;
  };
  dbg.attached = false;
  dbg.isAttached = () => dbg.attached;
  dbg.attach = () => {
    dbg.attached = true;
  };
  dbg.detach = () => {
    dbg.attached = false;
  };
  let childOrigin = 'https://auth.partner.test';
  let childLoaderId = 'loader-1';
  let ownerSandboxed = false;
  dbg.sendCommand = async (method, params, sessionId) => {
    if (method === 'Page.getFrameTree') {
      if (sessionId) {
        return {
          frameTree: {
            frame: {
              id: 'child-frame-1',
              url: `${childOrigin}/embed`,
              securityOrigin: childOrigin,
              loaderId: childLoaderId,
            },
          },
        };
      }
      return {
        frameTree: {
          frame: {
            id: 'main-frame',
            url: 'https://portal.example.test',
            securityOrigin: 'https://portal.example.test',
          },
        },
      };
    }
    if (method === 'DOM.getFrameOwner' && params?.frameId === 'child-frame-1') {
      return { backendNodeId: 501 };
    }
    if (method === 'DOM.describeNode' && params?.backendNodeId === 501) {
      return {
        node: {
          attributes: ownerSandboxed
            ? ['src', 'https://auth.partner.test/embed', 'sandbox', 'allow-same-origin allow-scripts']
            : ['src', 'https://auth.partner.test/embed'],
        },
      };
    }
    return {};
  };
  return {
    wc: { id: 99, debugger: dbg, isDestroyed: () => false },
    dbg,
    setChildState: (next: { origin?: string; loaderId?: string; sandboxed?: boolean }) => {
      if (next.origin !== undefined) childOrigin = next.origin;
      if (next.loaderId !== undefined) childLoaderId = next.loaderId;
      if (next.sandboxed !== undefined) ownerSandboxed = next.sandboxed;
    },
  };
}

void test('session.ts：实时刷新 OOPIF 子会话 securityOrigin / loaderId / isSandboxed（含非空 parentId 根帧）', async () => {
  const { wc, dbg, setChildState } = createFakeWc();
  await attachSession(wc as never);
  try {
    dbg.emit('message', {}, 'Target.attachedToTarget', {
      sessionId: 'sid-1',
      targetInfo: { targetId: 'tid-1', type: 'iframe', url: 'https://auth.partner.test/embed' },
    });
    await new Promise((r) => setTimeout(r, 20));
    let child = childSessions(wc as never)[0];
    assert.ok(child);
    assert.equal(child.frameId, 'child-frame-1');
    assert.equal(child.securityOrigin, 'https://auth.partner.test');
    assert.equal(child.loaderId, 'loader-1');
    assert.equal(child.isSandboxed, undefined);

    // Target.targetInfoChanged 更新 url
    dbg.emit('message', {}, 'Target.targetInfoChanged', {
      targetInfo: { targetId: 'tid-1', url: 'https://auth.partner.test/step2' },
    });
    assert.equal(childSessions(wc as never)[0]?.url, 'https://auth.partner.test/step2');

    // F-10 #1：OOPIF 根帧导航事件携带非空 parentId 也必须刷新 loaderId 与 securityOrigin
    dbg.emit(
      'message',
      {},
      'Page.frameNavigated',
      {
        frame: {
          id: 'child-frame-1',
          parentId: 'main-frame',
          url: 'https://other.partner.test/step3',
          securityOrigin: 'https://other.partner.test',
          loaderId: 'loader-1b',
        },
      },
      'sid-1',
    );
    assert.equal(childSessions(wc as never)[0]?.loaderId, 'loader-1b');
    assert.equal(childSessions(wc as never)[0]?.securityOrigin, 'https://other.partner.test');

    // Page.frameNavigated 导航到 opaque sandbox origin 立即标记 isSandboxed = true
    setChildState({ origin: 'null', loaderId: 'loader-2' });
    dbg.emit(
      'message',
      {},
      'Page.frameNavigated',
      {
        frame: { id: 'child-frame-1', url: 'https://evil.test/steal', securityOrigin: 'null', loaderId: 'loader-2' },
      },
      'sid-1',
    );
    child = childSessions(wc as never)[0];
    assert.equal(child?.loaderId, 'loader-2');
    assert.equal(child?.securityOrigin, 'null');
    assert.equal(child?.isSandboxed, true);
  } finally {
    detachSession(wc as never);
  }
});

void test('locator.ts：携带 frameId 的 target 严格锁定对应会话，绝不跨帧回退且 ARIA 拒绝缺 frameId 节点', async () => {
  const ctx = {
    wc: { id: 10 },
    childSessions: () => [{ sessionId: 'sid-a', frameId: 'frame-a', url: 'https://a.test' }],
    sendOn: async (_sid: string | undefined, method: string) => {
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main' } } };
      return {};
    },
  } as unknown as PageContext;

  const locked = await resolveLocatorTarget(ctx, { kind: 'backendNode', backendNodeId: 42, frameId: 'frame-a' });
  assert.deepEqual(locked, { backendNodeId: 42, sessionId: 'sid-a' });

  await assert.rejects(
    () => resolveLocatorTarget(ctx, { kind: 'backendNode', backendNodeId: 42, frameId: 'frame-missing' }),
    (err: Error & { code?: string }) => err.code === 'TARGET_NOT_FOUND',
  );
});

void test('form-actions.ts：焦点抢夺/onfocus 销毁 fail-closed 零字节、秘密回读零明文与 prevValue 掩码（0 告警）', async () => {
  const insertedTexts: string[] = [];
  let focusStolen = true;
  let focusThrows = false;
  let storedValue = '';
  let capturedPrevValue: unknown = 'UNSET';

  const makeCtx = (): PageContext =>
    ({
      wc: { id: 1, getURL: () => 'https://example.test/login', getZoomFactor: () => 1 },
      refs: {} as PageContext['refs'],
      pending: {
        consumePopup: () => null,
        consumeDownload: () => null,
        dialogOpen: () => null,
        takeDialogEvent: () => null,
        consumeFileChooser: () => null,
        receiptSince: () => ({}),
      },
      childSessions: () => [],
      backendIdFor: async () => 101,
      resolveTarget: async () => ({ backendNodeId: 101 }),
      frameOf: async () => ({ frameId: 'main' }),
      downloadById: () => null,
      tabIndex: () => 0,
      lastActivityAt: () => 0,
      record: () => {},
      send: async () => ({}),
      sendInput: async (method: string, params: Record<string, unknown>) => {
        if (method === 'Input.insertText') {
          const text = typeof params.text === 'string' ? params.text : '';
          insertedTexts.push(text);
          storedValue = text;
        }
      },
      sendOn: async (_sid: string | undefined, method: string, params?: Record<string, unknown>) => {
        if (method === 'Page.getFrameTree') {
          return {
            frameTree: {
              frame: {
                id: 'main',
                url: 'https://example.test/login',
                securityOrigin: 'https://example.test',
                loaderId: 'l1',
              },
            },
          };
        }
        if (method === 'DOM.getDocument') return { root: { nodeId: 1 } };
        if (method === 'DOM.pushNodesByBackendIdsToFrontend') return { nodeIds: [201] };
        if (method === 'DOM.describeNode') return { node: { nodeId: 201, backendNodeId: 101, frameId: 'main' } };
        if (method === 'DOM.getContentQuads') return { quads: [[10, 10, 210, 10, 210, 46, 10, 46]] };
        if (method === 'DOM.getBoxModel') return { model: { content: [10, 10, 210, 10, 210, 46, 10, 46] } };
        if (method === 'DOM.resolveNode') return { object: { objectId: 'obj-201' } };
        if (method === 'Runtime.callFunctionOn') {
          const fn = typeof params?.functionDeclaration === 'string' ? params.functionDeclaration : '';
          if (fn.includes('win.frameElement')) {
            return { result: { value: false } };
          }
          if (fn.includes('getBoundingClientRect') && fn.includes('checkVisibility')) {
            return {
              result: {
                value: {
                  visible: true,
                  stable: true,
                  enabled: true,
                  editable: true,
                  inert: false,
                  inViewport: true,
                  hit: { ok: true },
                },
              },
            };
          }
          if (fn.includes('docFocused') && fn.includes('targetFocused')) {
            if (focusThrows) throw new Error('Execution context was destroyed');
            return {
              result: { value: { docFocused: true, hasActive: true, targetFocused: !focusStolen } },
            };
          }
          if (fn.includes('isContentEditable') && fn.includes('length') && fn.includes('moved')) {
            return { result: { value: { length: storedValue.length, moved: false } } };
          }
          if (fn.includes('forceMaskPrev')) {
            const args = Array.isArray(params?.arguments) ? (params.arguments as Array<{ value?: unknown }>) : [];
            capturedPrevValue = args[2]?.value;
            return {
              result: {
                value: {
                  status: 'needsinput',
                  type: 'text',
                  isPassword: false,
                  isContentEditable: false,
                  selectedAll: true,
                  prevValue: '',
                  prevLength: 4,
                  maxLength: -1,
                },
              },
            };
          }
          if (fn.includes('RESOLVE_FILL_CONTROL') || fn.includes('inner = target.querySelectorAll')) {
            return { result: { value: undefined } };
          }
          if (fn.includes('elementFromPoint')) return { result: { value: true } };
          return { result: { value: undefined } };
        }
        return {};
      },
    }) as unknown as PageContext;

  // 1. 焦点被抢夺：零字节 Input.insertText
  await assert.rejects(
    () => fill(makeCtx(), '#pwd', '  秘密pass🔑  ', { isSecret: true, timeoutMs: 200 }),
    (err: Error & { code?: string }) => err.code === 'FILL_UNCONFIRMED',
  );
  assert.equal(insertedTexts.length, 0);

  // 2. F-04：焦点核验抛异常（如 onfocus 销毁节点）：严格 fail-closed 零字节 Input.insertText
  focusStolen = false;
  focusThrows = true;
  await assert.rejects(
    () => fill(makeCtx(), '#pwd', '  秘密pass🔑  ', { isSecret: true, timeoutMs: 200 }),
    (err: Error & { code?: string }) => err.code === 'FILL_UNCONFIRMED',
  );
  assert.equal(insertedTexts.length, 0);

  // 3. 焦点命中：完整保留首尾空格与 Unicode emoji、强制传 forceMaskPrev=true、仅长度回读校验通过
  focusThrows = false;
  const secretVal = '  秘密pass🔑  ';
  const ok = await fill(makeCtx(), '#pwd', secretVal, { isSecret: true, timeoutMs: 200 });
  assert.equal(ok.ok, true);
  assert.equal(capturedPrevValue, true, 'isSecret=true 必须传 forceMaskPrev=true 给 FILL_PREPARE_JS');
  assert.deepEqual(insertedTexts, [secretVal]);
  assert.equal(JSON.stringify(ok).includes(secretVal), false);
});

void test('fillSegmentedSecretCells：覆盖旧值绝不发 Backspace、逐格校验 frameId 与 readOnlyAntiAutofill 原生 blur→focus', async () => {
  const events: Array<{ method: string; text?: string; key?: string }> = [];
  let unlocked = false;
  let cellVal = '9';
  let activeIsEl = true;

  const makeOtpCtx = (frameIdOverride?: string): PageContext =>
    ({
      wc: { id: 2, getURL: () => 'https://otp.test/verify', getZoomFactor: () => 1 },
      refs: {} as PageContext['refs'],
      pending: {
        consumePopup: () => null,
        consumeDownload: () => null,
        dialogOpen: () => null,
        takeDialogEvent: () => null,
        consumeFileChooser: () => null,
        receiptSince: () => ({}),
      },
      childSessions: () => [],
      backendIdFor: async () => 301,
      resolveTarget: async () => ({ backendNodeId: 301 }),
      frameOf: async () => ({ frameId: frameIdOverride ?? 'main' }),
      downloadById: () => null,
      tabIndex: () => 0,
      lastActivityAt: () => 0,
      record: () => {},
      send: async () => ({}),
      sendInput: async (method: string, params: Record<string, unknown>) => {
        if (method === 'Input.insertText') {
          const text = typeof params.text === 'string' ? params.text : '';
          events.push({ method, text });
          cellVal = text;
        } else if (method === 'Input.dispatchKeyEvent') {
          events.push({ method, key: typeof params.key === 'string' ? params.key : undefined });
        }
      },
      sendOn: async (_sid: string | undefined, method: string, params?: Record<string, unknown>) => {
        if (method === 'Page.getFrameTree') {
          return {
            frameTree: {
              frame: {
                id: frameIdOverride ?? 'main',
                url: 'https://otp.test/verify',
                securityOrigin: 'https://otp.test',
                loaderId: 'otp-l1',
              },
            },
          };
        }
        if (method === 'DOM.getDocument') return { root: { nodeId: 1 } };
        if (method === 'DOM.pushNodesByBackendIdsToFrontend') return { nodeIds: [401] };
        if (method === 'DOM.describeNode') {
          return { node: { nodeId: 401, backendNodeId: 301, frameId: frameIdOverride ?? 'main' } };
        }
        if (method === 'DOM.getContentQuads') return { quads: [[10, 10, 46, 10, 46, 46, 10, 46]] };
        if (method === 'DOM.getBoxModel') return { model: { content: [10, 10, 46, 10, 46, 46, 10, 46] } };
        if (method === 'DOM.resolveNode') return { object: { objectId: 'obj-401' } };
        if (method === 'Runtime.callFunctionOn') {
          const fn = typeof params?.functionDeclaration === 'string' ? params.functionDeclaration : '';
          if (fn.includes('win.frameElement')) return { result: { value: false } };
          if (fn.includes('checkVisibility')) {
            return {
              result: {
                value: {
                  visible: true,
                  stable: true,
                  enabled: true,
                  editable: true,
                  inert: false,
                  inViewport: true,
                  hit: { ok: true },
                },
              },
            };
          }
          if (fn.includes('docFocused') && fn.includes('targetFocused')) {
            return { result: { value: { docFocused: true, hasActive: true, targetFocused: true } } };
          }
          if (fn.includes('el.blur()') && fn.includes('el.focus()')) {
            unlocked = true;
            return { result: { value: true } };
          }
          if (fn.includes('setSelectionRange')) {
            return {
              result: {
                value: {
                  status: 'needsinput',
                  type: 'tel',
                  isPassword: false,
                  isContentEditable: false,
                  selectedAll: true,
                  prevLength: 1,
                  maxLength: 1,
                },
              },
            };
          }
          if (fn.includes('isContentEditable') && fn.includes('length') && fn.includes('moved')) {
            return { result: { value: { length: cellVal.length, moved: false } } };
          }
          if (fn.includes('return active === el')) return { result: { value: activeIsEl } };
          if (fn.includes('forceMaskPrev')) {
            return {
              result: {
                value: {
                  status: 'needsinput',
                  type: 'password',
                  isPassword: true,
                  isContentEditable: false,
                  selectedAll: true,
                  prevValue: '',
                  prevLength: 0,
                  maxLength: -1,
                },
              },
            };
          }
          if (fn.includes('elementFromPoint')) return { result: { value: true } };
          return { result: { value: undefined } };
        }
        return {};
      },
    }) as unknown as PageContext;

  // 1. 分段 OTP 覆写旧值：4 格全部输入成功且零 Backspace 事件
  const otpRes = await fill(makeOtpCtx('main'), '#otp-0', '1234', {
    isSecret: true,
    expectedFrameId: 'main',
    expectedFrameOrigin: 'https://otp.test',
    segmentedTargets: ['#otp-0', '#otp-1', '#otp-2', '#otp-3'],
    timeoutMs: 500,
  });
  assert.equal(otpRes.ok, true);
  assert.deepEqual(
    events.filter((e) => e.method === 'Input.insertText').map((e) => e.text),
    ['1', '2', '3', '4'],
  );
  assert.equal(
    events.some((e) => e.key === 'Backspace'),
    false,
    '分段 OTP 覆写旧值禁止发 Backspace',
  );

  // 2. 分段 OTP expectedFrameId 不匹配必须 fail-closed 抛 PATH_DENIED
  await assert.rejects(
    () =>
      fill(makeOtpCtx('other-frame'), '#otp-0', '1234', {
        isSecret: true,
        expectedFrameId: 'main',
        segmentedTargets: ['#otp-0', '#otp-1', '#otp-2', '#otp-3'],
        timeoutMs: 500,
      }),
    (err: Error & { code?: string }) => err.code === 'PATH_DENIED',
  );

  // 3. readOnlyAntiAutofill 已获焦框触发原生 blur→focus 解锁
  activeIsEl = true;
  cellVal = 'abcd';
  const roRes = await fill(makeOtpCtx('main'), '#pwd', 'abcd', {
    isSecret: true,
    readOnlyAntiAutofill: true,
    timeoutMs: 500,
  });
  assert.equal(roRes.ok, true);
  assert.equal(unlocked, true);
});

void test('policy.ts：FQDN 尾点、子域 HTTP 降级与 localhost/intranet 放行顺序修复', () => {
  // F-05：FQDN 尾点归一化
  assert.equal(findInvalidSecretDomain(['github.io.']), 'github.io.');
  assert.equal(findInvalidSecretDomain(['com.']), 'com.');
  assert.equal(findInvalidSecretDomain(['*.vercel.app.']), '*.vercel.app.');
  assert.equal(hostAllowed('https://evil.github.io./login', ['github.io.']), false);
  assert.equal(hostAllowed('https://evil.com./login', ['com.']), false);
  assert.equal(hostAllowed('https://a.vercel.app./login', ['*.vercel.app.']), false);
  assert.equal(
    isHttpDowngrade('http://admin.example.com.', ['admin.example.com'], ['https://admin.example.com'], false),
    true,
  );
  // F-05：常规域名子域 HTTPS→HTTP 降级阻断
  assert.equal(isHttpDowngrade('http://sub.example.com', ['example.com'], ['https://example.com'], false), true);

  // F-06：localhost / 单标签内网主机不被误判为公共后缀，且禁止单标签子域继承
  assert.equal(isBarePublicSuffix('localhost'), false);
  assert.equal(isBarePublicSuffix('localhost:8080'), false);
  assert.equal(isBarePublicSuffix('intranet'), false);
  assert.equal(isBarePublicSuffix('intranet:8080'), false);
  assert.equal(isBarePublicSuffix('intranet.local:8080'), false);
  assert.equal(hostAllowed('http://localhost:8080/login', ['localhost:8080']), true);
  assert.equal(hostAllowed('http://localhost:9090/login', ['localhost:8080']), false);
  assert.equal(hostAllowed('http://intranet:8080/login', ['intranet:8080']), true);
  assert.equal(hostAllowed('http://evil.intranet/login', ['intranet']), false);

  // 裸 ICANN TLD 与裸保留伪顶级后缀硬拒
  assert.equal(isBarePublicSuffix('com'), true);
  assert.equal(isBarePublicSuffix('local'), true);
  assert.equal(isBarePublicSuffix('*.local'), true);
  assert.equal(isBarePublicSuffix('github.io'), true);
  assert.equal(isBarePublicSuffix('*.vercel.app'), true);
  assert.equal(isBarePublicSuffix('cloudfront.net'), true);
  assert.equal(isBarePublicSuffix('alice.github.io'), false);
  assert.equal(isBarePublicSuffix('127.0.0.1'), false);
  assert.equal(hostAllowed('https://bob.github.io/login', ['alice.github.io']), false);
  assert.equal(
    hostAllowed('http://127.0.0.1:18902/login', undefined, { allowedOrigins: ['http://127.0.0.1:18901'] }),
    false,
  );
});

void test('fillSecretInto：同源 sandbox iframe 与双层嵌套跨源 OOPIF 祖先 sandbox 硬拒（SANDBOX_FRAME_DENIED）', async () => {
  // 1. 同源 <iframe sandbox="allow-same-origin allow-forms allow-scripts">（S2-P0-1）
  let sameOriginFills = 0;
  await assert.rejects(
    () =>
      fillSecretInto(
        {
          manager: {
            withInputContext: async (_id: string, _s: unknown, _t: unknown, fn: () => Promise<unknown>) => fn(),
          } as never,
          environmentId: 'env-1',
          space: 'person',
          controller: {
            currentUrl: () => 'https://same.test/login',
            page: {
              childSessions: () => [],
              resolveTarget: async () => ({ backendNodeId: 601 }),
              backendIdFor: async () => 601,
              frameOf: async () => ({ frameId: 'same-subframe' }),
              sendOn: async (_sid: string | undefined, method: string, params?: Record<string, unknown>) => {
                if (method === 'Page.getFrameTree') {
                  return {
                    frameTree: {
                      frame: { id: 'main', url: 'https://same.test/login', securityOrigin: 'https://same.test' },
                      childFrames: [
                        {
                          frame: {
                            id: 'same-subframe',
                            parentId: 'main',
                            url: 'https://same.test/inner',
                            securityOrigin: 'https://same.test',
                          },
                        },
                      ],
                    },
                  };
                }
                if (method === 'DOM.getDocument') return { root: { nodeId: 1 } };
                if (method === 'DOM.pushNodesByBackendIdsToFrontend') return { nodeIds: [602] };
                if (method === 'DOM.resolveNode') return { object: { objectId: 'obj-602' } };
                if (method === 'Runtime.callFunctionOn') return { result: { value: true } };
                if (method === 'DOM.describeNode' && params?.backendNodeId === 601) {
                  return { node: { frameId: 'same-subframe' } };
                }
                if (method === 'DOM.getFrameOwner' && params?.frameId === 'same-subframe') {
                  return { backendNodeId: 600 };
                }
                if (method === 'DOM.describeNode' && params?.backendNodeId === 600) {
                  return { node: { attributes: ['sandbox', 'allow-same-origin allow-forms allow-scripts'] } };
                }
                return {};
              },
            },
            fill: async () => {
              sameOriginFills += 1;
            },
          } as never,
        },
        '#inner-pwd',
        'pw-[REDACTED]',
      ),
    (err: Error & { code?: string }) => err.code === 'SANDBOX_FRAME_DENIED',
  );
  assert.equal(sameOriginFills, 0);

  // 2. 多层嵌套跨源 OOPIF：Main → sandboxed OOPIF A → OOPIF B（S1-F-03）
  let nestedFills = 0;
  await assert.rejects(
    () =>
      fillSecretInto(
        {
          manager: {
            withInputContext: async (_id: string, _s: unknown, _t: unknown, fn: () => Promise<unknown>) => fn(),
          } as never,
          environmentId: 'env-1',
          space: 'person',
          controller: {
            currentUrl: () => 'https://portal.test/login',
            page: {
              childSessions: () => [
                { sessionId: 'sid-A', frameId: 'frame-A', url: 'https://outer.test', isSandboxed: false },
                { sessionId: 'sid-B', frameId: 'frame-B', url: 'https://inner.test', isSandboxed: false },
              ],
              resolveTarget: async () => ({ backendNodeId: 701, sessionId: 'sid-B' }),
              backendIdFor: async () => 701,
              frameOf: async () => ({ frameId: 'frame-B', sessionId: 'sid-B' }),
              sendOn: async (sid: string | undefined, method: string, params?: Record<string, unknown>) => {
                if (method === 'Page.getFrameTree') {
                  if (sid === 'sid-A') {
                    return {
                      frameTree: {
                        frame: { id: 'frame-A', url: 'https://outer.test', securityOrigin: 'https://outer.test' },
                      },
                    };
                  }
                  if (sid === 'sid-B') {
                    return {
                      frameTree: {
                        frame: { id: 'frame-B', url: 'https://inner.test', securityOrigin: 'https://inner.test' },
                      },
                    };
                  }
                  return {
                    frameTree: {
                      frame: { id: 'main', url: 'https://portal.test/login', securityOrigin: 'https://portal.test' },
                    },
                  };
                }
                if (method === 'DOM.getDocument') return { root: { nodeId: 1 } };
                if (method === 'DOM.pushNodesByBackendIdsToFrontend') return { nodeIds: [702] };
                if (method === 'DOM.resolveNode') return { object: { objectId: 'obj-702' } };
                if (method === 'Runtime.callFunctionOn') return { result: { value: false } };
                if (method === 'DOM.describeNode' && params?.backendNodeId === 701)
                  return { node: { frameId: 'frame-B' } };
                // sid-B 的 owner 在 sid-A 内（非 sandbox）
                if (method === 'DOM.getFrameOwner' && sid === 'sid-A' && params?.frameId === 'frame-B') {
                  return { backendNodeId: 800 };
                }
                if (method === 'DOM.describeNode' && sid === 'sid-A' && params?.backendNodeId === 800) {
                  return { node: { attributes: ['src', 'https://inner.test'] } };
                }
                // sid-A 的 owner 在主会话内且带 sandbox！
                if (method === 'DOM.getFrameOwner' && !sid && params?.frameId === 'frame-A') {
                  return { backendNodeId: 900 };
                }
                if (method === 'DOM.describeNode' && !sid && params?.backendNodeId === 900) {
                  return { node: { attributes: ['sandbox', 'allow-same-origin allow-scripts'] } };
                }
                return {};
              },
            },
            fill: async () => {
              nestedFills += 1;
            },
          } as never,
        },
        { kind: 'backendNode', backendNodeId: 701, frameId: 'frame-B' },
        'pw-[REDACTED]',
        { allowCrossOriginFrame: true },
      ),
    (err: Error & { code?: string }) => err.code === 'SANDBOX_FRAME_DENIED',
  );
  assert.equal(nestedFills, 0);
});

void test('approval-gate.ts：account.unrestrictedFill 禁合并与 allowLanListen=true 高危必审 / 关回免审', async () => {
  const lanEnable = {
    adminCaller: 'trusted-ui' as const,
    actionKind: 'config.set' as const,
    policy: 'auto' as const,
    pluginId: WHISTLE_PLUGIN_ID,
    settingKey: 'allowLanListen',
    settingValuePreview: 'true',
  };
  assert.equal(isHighRiskSettingEnable(lanEnable), true);
  assert.deepEqual(requiresPluginApproval(lanEnable), { required: true, mandatory: true });
  const lanReq = buildApprovalRequest(lanEnable, 'nonce-lan', true);
  assert.ok(lanReq.riskWarnings.some((w) => w.includes('LAN 监听')));

  const lanDisable = { ...lanEnable, settingValuePreview: 'false' };
  assert.equal(isHighRiskSettingEnable(lanDisable), false);
  assert.deepEqual(requiresPluginApproval(lanDisable), { required: false, mandatory: false });

  const openedNonces: string[] = [];
  const resolvers: Array<(approved: boolean) => void> = [];
  const gate = new PluginApprovalGate({
    isHeadless: () => false,
    openApprovalOverlay: async (req) => {
      openedNonces.push(req.approvalNonce);
      return new Promise<boolean>((resolve) => resolvers.push(resolve));
    },
  });
  const baseInput = {
    adminCaller: 'trusted-ui' as const,
    actionKind: 'account.unrestrictedFill' as const,
    policy: 'auto' as const,
    pluginId: 'com.warren.accounts',
    unrestrictedFillMeta: { origin: 'https://a.test', space: 'person' as const },
    canonicalArgs: { origin: 'https://a.test', accountId: '1' },
  };
  assert.deepEqual(requiresPluginApproval(baseInput), { required: true, mandatory: true });

  const p1 = gate.request(baseInput);
  const p2 = gate.request(baseInput);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(openedNonces.length, 1);
  resolvers[0]!(true);
  await p1;
  gate.notifyOverlayClosed();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(openedNonces.length, 2, '两次并发 unrestrictedFill 必须分别弹出独立审批卡，严禁合并');
  assert.notEqual(openedNonces[0], openedNonces[1]);
  resolvers[1]!(true);
  await p2;
});

void test('api/browser.ts：OD-2 预解析权威帧、等待期子帧导航 TOCTOU、缺省 accountId 禁复用与非法 frame 参数拒绝', async () => {
  let approvals = 0;
  let lastApprovalMeta: { origin?: string; frameOrigin?: string; frameId?: string } | undefined;
  let childOrigin = 'https://partner.test';
  let childLoader = 'ld-1';
  let navOnApprove = false;
  let fills = 0;

  const gate = new PluginApprovalGate({
    isHeadless: () => false,
    openApprovalOverlay: async (req) => {
      approvals += 1;
      lastApprovalMeta = req.unrestrictedFillMeta;
      if (navOnApprove) {
        childOrigin = 'https://evil.test';
        childLoader = 'ld-2';
      }
      return true;
    },
  });

  const makePageHandlers = (caller: 'ui' | 'agent', targetSessionId?: string) =>
    createHandlers({
      pluginId: 'com.warren.accounts',
      currentEnvironmentId: () => 'env-od2',
      currentCaller: () => caller,
      require: () => undefined,
      approvalGate: gate,
      manager: {
        get: () => ({
          id: 'env-od2',
          activeSpaceId: caller === 'ui' ? 'person' : 'agent',
          runtime: { runId: 'run-od2' },
        }),
        assertWritable: () => ({ leaseId: 'lease-1' }),
        controllerFor: () => ({
          currentUrl: () => 'https://portal.test/login',
          page: {
            childSessions: () =>
              targetSessionId
                ? [
                    {
                      sessionId: 'sid-c',
                      frameId: 'f-c',
                      url: `${childOrigin}/embed`,
                      securityOrigin: childOrigin,
                      loaderId: childLoader,
                    },
                  ]
                : [],
            resolveTarget: async () =>
              targetSessionId ? { backendNodeId: 12, sessionId: 'sid-c' } : { backendNodeId: 11 },
            backendIdFor: async () => (targetSessionId ? 12 : 11),
            frameOf: async () => (targetSessionId ? { frameId: 'f-c', sessionId: 'sid-c' } : { frameId: 'main' }),
            sendOn: async (sid: string | undefined, method: string, params?: Record<string, unknown>) => {
              if (method === 'Page.getFrameTree') {
                return sid === 'sid-c'
                  ? {
                      frameTree: {
                        frame: {
                          id: 'f-c',
                          url: `${childOrigin}/embed`,
                          securityOrigin: childOrigin,
                          loaderId: childLoader,
                        },
                      },
                    }
                  : {
                      frameTree: {
                        frame: {
                          id: 'main',
                          url: 'https://portal.test/login',
                          securityOrigin: 'https://portal.test',
                          loaderId: 'm-1',
                        },
                      },
                    };
              }
              if (method === 'DOM.getDocument') return { root: { nodeId: 1 } };
              if (method === 'DOM.pushNodesByBackendIdsToFrontend') return { nodeIds: [21] };
              if (method === 'DOM.resolveNode') return { object: { objectId: 'obj-21' } };
              if (method === 'Runtime.callFunctionOn') return { result: { value: false } };
              if (method === 'DOM.describeNode' && params?.backendNodeId === 12) return { node: { frameId: 'f-c' } };
              if (method === 'DOM.describeNode' && params?.backendNodeId === 11) return { node: { frameId: 'main' } };
              if (method === 'DOM.getFrameOwner' && !sid && params?.frameId === 'f-c') return { backendNodeId: 91 };
              if (method === 'DOM.describeNode' && !sid && params?.backendNodeId === 91)
                return { node: { attributes: ['src', `${childOrigin}/embed`] } };
              return {};
            },
          },
          fill: async () => {
            fills += 1;
          },
        }),
        withInputContext: async (_id: string, _s: unknown, _t: unknown, fn: () => Promise<unknown>) => fn(),
      } as never,
      storage: {} as never,
      settings: { get: () => ({}) } as never,
      descriptors: [],
      record: () => {},
      log: () => {},
      signal: () => {},
      withLease: async (_e, fn) => fn('lease-1'),
    });

  // 1. 同批 username -> password 共用 1 次核准，重放 password 必重审
  const agentHandlers = makePageHandlers('agent');
  const batchId = 'batch-12345678';
  await dispatchHostCall(agentHandlers, 'browser.fillSecret', [
    'env-od2',
    '#u',
    'user',
    { accountId: '9', unrestrictedBatchId: batchId, secretFieldKind: 'username', fieldKinds: ['username', 'password'] },
  ]);
  await dispatchHostCall(agentHandlers, 'browser.fillSecret', [
    'env-od2',
    '#p',
    'pw-[REDACTED]',
    { accountId: '9', unrestrictedBatchId: batchId, secretFieldKind: 'password' },
  ]);
  assert.equal(approvals, 1);

  await dispatchHostCall(agentHandlers, 'browser.fillSecret', [
    'env-od2',
    '#p',
    'pw-[REDACTED]',
    { accountId: '9', unrestrictedBatchId: batchId, secretFieldKind: 'password' },
  ]);
  assert.equal(approvals, 2);

  // 2. F-07 #2：缺省 accountId 禁止复用批票据
  await dispatchHostCall(agentHandlers, 'browser.fillSecret', [
    'env-od2',
    '#u',
    'user',
    { unrestrictedBatchId: 'batch-no-acct', secretFieldKind: 'username' },
  ]);
  await dispatchHostCall(agentHandlers, 'browser.fillSecret', [
    'env-od2',
    '#p',
    'pw-[REDACTED]',
    { unrestrictedBatchId: 'batch-no-acct', secretFieldKind: 'password' },
  ]);
  assert.equal(approvals, 4);

  // 3. F-07 #1：非法 expectedFrameId / expectedFrameOrigin fail-closed 抛 PATH_DENIED
  for (const bad of [
    { expectedFrameId: '' },
    { expectedFrameId: '   ' },
    { expectedFrameOrigin: 123 },
    { expectedLoaderId: '' },
  ]) {
    await assert.rejects(
      () => dispatchHostCall(agentHandlers, 'browser.fillSecret', ['env-od2', '#p', 'pw-[REDACTED]', bad]),
      (err: Error & { code?: string }) => err.code === 'PATH_DENIED',
    );
  }

  // 4. Agent 传任何跨源豁免标志 fail-closed 抛 PATH_DENIED
  for (const flag of [{ allowCrossOrigin: true }, { allowCrossOriginPage: true }, { allowCrossOriginFrame: true }]) {
    await assert.rejects(
      () => dispatchHostCall(agentHandlers, 'browser.fillSecret', ['env-od2', '#p', 'pw-[REDACTED]', flag]),
      (err: Error & { code?: string }) => err.code === 'PATH_DENIED',
    );
  }

  // 5. F-01：UI 不传 frameId 但目标实际在跨源子帧，审批卡必须展示权威 frameOrigin
  const uiCrossHandlers = makePageHandlers('ui', 'sid-c');
  fills = 0;
  navOnApprove = false;
  await dispatchHostCall(uiCrossHandlers, 'browser.fillSecret', [
    'env-od2',
    '#pwd',
    'pw-[REDACTED]',
    { space: 'person', allowCrossOriginFrame: true, accountId: '55' },
  ]);
  assert.equal(lastApprovalMeta?.frameOrigin, 'https://partner.test');
  assert.equal(lastApprovalMeta?.frameId, 'f-c');
  assert.equal(fills, 1);

  // 6. F-02：等待用户点击审批期间子帧导航跳转到 evil.test，必须零写入拦截（PATH_DENIED）
  fills = 0;
  navOnApprove = true;
  await assert.rejects(
    () =>
      dispatchHostCall(uiCrossHandlers, 'browser.fillSecret', [
        'env-od2',
        '#pwd',
        'pw-[REDACTED]',
        { space: 'person', allowCrossOriginFrame: true, accountId: '56' },
      ]),
    (err: Error & { code?: string }) => err.code === 'PATH_DENIED',
  );
  assert.equal(fills, 0);
});

void test('dead-proxy-recovery.ts：安全模式全量回退、单端口精准自愈、孤儿 CA/损坏 URL/非回环零外联', async () => {
  const probedHosts: string[] = [];
  const envs = [
    { id: 'env-live', proxy: 'http://127.0.0.1:18901', proxyOwnerPlugin: WHISTLE_PLUGIN_ID },
    { id: 'env-dead', proxy: 'http://127.0.0.1:18902', proxyOwnerPlugin: WHISTLE_PLUGIN_ID },
    { id: 'env-orphan-ca', caOwnerPlugin: WHISTLE_PLUGIN_ID },
    { id: 'env-bad-url', proxy: 'not-a-url', proxyOwnerPlugin: WHISTLE_PLUGIN_ID },
    { id: 'env-external', proxy: 'http://8.8.8.8:8080', proxyOwnerPlugin: WHISTLE_PLUGIN_ID },
    { id: 'env-other', proxy: 'http://127.0.0.1:9999', proxyOwnerPlugin: 'com.other.plugin' },
  ];
  const recoveredCalls: Array<{ envIds?: ReadonlyArray<string>; reason?: string }> = [];

  // 1. safeMode 全量回退
  const safeRes = await recoverDeadWhistleProxies({
    safeMode: true,
    listEnvironments: () => envs,
    getPluginState: () => ({ installed: true, enabled: true, status: 'running' }),
    revertManagedConfigs: async (_pid, envIds) => {
      recoveredCalls.push({ envIds });
      return envIds ? [...envIds] : ['env-live', 'env-dead', 'env-orphan-ca', 'env-bad-url', 'env-external'];
    },
    recordRecovered: (_ids, reason) => {
      recoveredCalls.push({ reason });
    },
  });
  assert.deepEqual(safeRes, ['env-live', 'env-dead', 'env-orphan-ca', 'env-bad-url', 'env-external']);
  assert.equal(recoveredCalls[0]?.envIds, undefined);
  assert.equal(recoveredCalls[1]?.reason, 'safe-mode');

  // 2. 插件运行中：精准回退死端口 + 孤儿 CA + 损坏 URL + 非回环代理（绝不对外网 8.8.8.8 发起探测！）
  recoveredCalls.length = 0;
  const partialRes = await recoverDeadWhistleProxies({
    safeMode: false,
    retryDelayMs: 5,
    listEnvironments: () => envs,
    getPluginState: () => ({ installed: true, enabled: true, status: 'running' }),
    probePortAlive: async (host, port) => {
      probedHosts.push(`${host}:${port}`);
      return port === 18901;
    },
    revertManagedConfigs: async (_pid, envIds) => {
      recoveredCalls.push({ envIds });
      return envIds ? [...envIds] : [];
    },
    recordRecovered: (_ids, reason) => {
      recoveredCalls.push({ reason });
    },
  });
  assert.deepEqual(partialRes, ['env-orphan-ca', 'env-bad-url', 'env-external', 'env-dead']);
  assert.equal(
    probedHosts.some((ep) => ep.includes('8.8.8.8')),
    false,
    '严禁对非回环外部主机发起 TCP 探活',
  );
  assert.equal(recoveredCalls[1]?.reason, 'dead-port');
});
