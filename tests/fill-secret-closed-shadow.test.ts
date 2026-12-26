import test from 'node:test';
import assert from 'node:assert/strict';
import { assertSecretDomain } from '../src/main/browser/fill-secret.ts';
import { executeGuardedFillInput, snapshotPreFocusInputMeta } from '../src/main/browser/form-fill-helpers.ts';
import type { PageContext } from '../src/main/browser/ctx.ts';

function asText(val: unknown): string {
  return typeof val === 'string' ? val : '';
}

function makeSecretCtx(options: {
  initialType?: string;
  liveType?: string;
  focusSequence?: Array<{ docFocused: boolean; hasActive: boolean; targetFocused: boolean }>;
  events: string[];
  onTypeCheck?: () => void;
}): PageContext {
  const baselineFrame = {
    id: 'main',
    url: 'https://example.test/login',
    securityOrigin: 'https://example.test',
    loaderId: 'ldr-1',
  };
  let focusCalls = 0;
  const focusSeq = options.focusSequence ?? [{ docFocused: true, hasActive: true, targetFocused: true }];
  return {
    sendOn: async (_sid: string | undefined, method: string, params?: Record<string, unknown>) => {
      if (method === 'Page.getFrameTree') {
        return { frameTree: { frame: baselineFrame, childFrames: [] } } as never;
      }
      if (method === 'DOM.resolveNode') return { object: { objectId: 'obj-1' } } as never;
      if (method === 'Runtime.callFunctionOn') {
        const fn = asText(params?.functionDeclaration);
        if (fn.includes('tagName') && fn.includes('return { tagName, type }')) {
          return { result: { value: { tagName: 'input', type: options.initialType ?? 'password' } } } as never;
        }
        if (fn.includes("hasAttribute('sandbox')")) {
          return { result: { value: false } } as never;
        }
        if (fn.includes('isTargetActuallyFocused')) {
          const item = focusSeq[Math.min(focusCalls, focusSeq.length - 1)]!;
          focusCalls += 1;
          return { result: { value: item } } as never;
        }
        if (fn.includes('typeof target.type')) {
          options.onTypeCheck?.();
          return { result: { value: options.liveType ?? 'password' } } as never;
        }
      }
      return {} as never;
    },
    sendInput: async (method: string, params?: Record<string, unknown>) => {
      const label = asText(params?.text) || asText(params?.key);
      options.events.push(`${method}:${label}`);
      return {} as never;
    },
    childSessions: () => [],
    frameOf: async () => undefined,
  } as unknown as PageContext;
}

void test('CF-P2-09: assertSecretDomain 对 FQDN 尾随点做归一化匹配', () => {
  assert.doesNotThrow(() => {
    assertSecretDomain(
      {
        manager: {} as never,
        environmentId: 'e1',
        space: 'agent',
        controller: { currentUrl: () => 'https://example.com./login' } as never,
      },
      {
        allowedDomains: ['example.com'],
        expectedOrigin: 'https://example.com',
        expectedUrl: 'https://example.com./login',
      },
    );
  });

  assert.throws(
    () => {
      assertSecretDomain(
        {
          manager: {} as never,
          environmentId: 'e1',
          space: 'agent',
          controller: { currentUrl: () => 'https://evil.example/login' } as never,
        },
        { expectedOrigin: 'https://example.com.' },
      );
    },
    (err: Error & { code?: string }) => err.code === 'PATH_DENIED',
  );
});

void test('CF-P1-03: onfocus 篡改 password -> text 与 Backspace 抢焦均在 Input.insertText 前零字节阻断', async () => {
  const baselineFrame = {
    frameId: 'main',
    url: 'https://example.test/login',
    securityOrigin: 'https://example.test',
    loaderId: 'ldr-1',
    isSandboxed: false,
    isSubframe: false,
    ownerChainVerified: true,
  };

  // 1. onfocus 篡改 type="text"（即便 isRequestedSecret=false 的普通 browser.fill 也必须保护）
  const typeEvents: string[] = [];
  let typeChecked = 0;
  const typeCtx = makeSecretCtx({
    initialType: 'password',
    liveType: 'text',
    events: typeEvents,
    onTypeCheck: () => {
      typeChecked += 1;
    },
  });
  const preFocusMeta = await snapshotPreFocusInputMeta(typeCtx, 1, undefined);
  assert.deepEqual(preFocusMeta, { tagName: 'input', type: 'password' });

  await assert.rejects(
    () =>
      executeGuardedFillInput({
        ctx: typeCtx,
        nodeId: 1,
        backendNodeId: 10,
        sessionId: undefined,
        value: 'CanaryPwd',
        clearFirst: true,
        isRequestedSecret: false,
        preFocusMeta,
        outcome: { status: 'needsinput', isPassword: false, selectedAll: true, prevLength: 1 },
        baselineFrame,
        resolveFallbackBaseline: async () => baselineFrame,
      }),
    (err: Error & { code?: string }) => err.code === 'PATH_DENIED',
  );
  assert.ok(typeChecked >= 1);
  assert.equal(
    typeEvents.some((e) => e.startsWith('Input.insertText:')),
    false,
    '被篡改 type 后禁止发送任何字节到 Input.insertText',
  );

  // 2. Backspace 清空后焦点被劫持（第 1 次聚焦成功 -> Backspace -> 第 2 次 onBeforeInsert 聚焦失败）
  const hijackEvents: string[] = [];
  const hijackCtx = makeSecretCtx({
    initialType: 'password',
    liveType: 'password',
    focusSequence: [
      { docFocused: true, hasActive: true, targetFocused: true },
      { docFocused: true, hasActive: true, targetFocused: false },
    ],
    events: hijackEvents,
  });
  await assert.rejects(
    () =>
      executeGuardedFillInput({
        ctx: hijackCtx,
        nodeId: 1,
        backendNodeId: 10,
        sessionId: undefined,
        value: 'CanaryPwd',
        clearFirst: true,
        isRequestedSecret: true,
        preFocusMeta,
        outcome: { status: 'needsinput', isPassword: true, selectedAll: true, prevLength: 1 },
        baselineFrame,
        resolveFallbackBaseline: async () => baselineFrame,
      }),
    (err: Error & { code?: string }) => err.code === 'FILL_UNCONFIRMED',
  );
  assert.equal(
    hijackEvents.some((e) => e.startsWith('Input.dispatchKeyEvent:Backspace')),
    true,
  );
  assert.equal(
    hijackEvents.some((e) => e.startsWith('Input.insertText:')),
    false,
    'Backspace 抢焦后禁止发送任何字节到 Input.insertText',
  );
});
