import test from 'node:test';
import assert from 'node:assert/strict';
import { click, dblclick, hover } from '../src/main/browser/pointer-actions.ts';
import { fill } from '../src/main/browser/form-actions.ts';
import { screenshot } from '../src/main/browser/screenshot.ts';
import { waitForFunction, waitForSelector, waitForURL } from '../src/main/browser/waits.ts';
import { createFakePageContext } from './helpers/fake-cdp.ts';

test('pointer-actions：click / dblclick / hover 走可用性检查、派发键鼠并记录视觉轨迹', async () => {
  const h = createFakePageContext();
  const clicked = await click(h.ctx, '#submit', { noWaitAfter: true, label: '提交' });
  assert.equal(clicked.url, 'https://example.test/app');
  assert.equal(clicked.navigation, 'none');
  const types = h.inputCalls.filter((c) => c.method === 'Input.dispatchMouseEvent').map((c) => c.params?.type);
  assert.ok(types.includes('mousePressed'));
  assert.ok(types.includes('mouseReleased'));
  assert.equal(h.visualActions[0]?.kind, 'click');

  h.inputCalls.length = 0;
  await dblclick(h.ctx, '#item', { noWaitAfter: true });
  const pressCounts = h.inputCalls
    .filter((c) => c.method === 'Input.dispatchMouseEvent' && c.params?.type === 'mousePressed')
    .map((c) => c.params?.clickCount);
  assert.deepEqual(pressCounts, [1, 2]);

  h.visualActions.length = 0;
  await hover(h.ctx, '#menu', { label: '菜单' });
  assert.equal(h.visualActions[0]?.kind, 'hover');
});

test('form-actions：fill 输入明文绝不进视觉轨迹，且不可编辑目标抛 TARGET_NOT_FILLABLE', async () => {
  const h = createFakePageContext({
    onSend: async (method, params) => {
      if (method === 'Runtime.callFunctionOn') {
        if (params?.returnByValue === false) return { result: {} };
        const decl = typeof params?.functionDeclaration === 'string' ? params.functionDeclaration : '';
        if (decl.includes('win.frameElement')) {
          return { result: { value: false } };
        }
        if (decl.includes('docFocused') && decl.includes('targetFocused')) {
          return { result: { value: { docFocused: true, hasActive: true, targetFocused: true } } };
        }
        if (decl.includes('numberInvalid')) {
          return {
            result: {
              value: { status: 'needsinput', selectedAll: true, isPassword: true, prevLength: 0 },
            },
          };
        }
        if (decl.includes('isContentEditable') && decl.includes('length') && decl.includes('moved')) {
          return { result: { value: { length: 'my-secret-pw-123'.length, moved: false } } };
        }
        if (decl.includes('activeElement')) {
          return { result: { value: { value: 'ok', moved: false } } };
        }
      }
      return undefined;
    },
  });

  const secret = 'my-secret-pw-123';
  const res = await fill(h.ctx, '#password', secret);
  assert.equal(res.ok, true);
  assert.ok(h.inputCalls.some((c) => c.method === 'Input.insertText' && c.params?.text === secret));
  assert.ok(h.visualActions.every((v) => !String(v.label ?? '').includes(secret) && v.kind === 'fill'));

  const nonEditable = createFakePageContext({
    onSend: async (method, params) => {
      if (method === 'Runtime.callFunctionOn') {
        if (params?.returnByValue === false) return { result: {} };
        const decl = typeof params?.functionDeclaration === 'string' ? params.functionDeclaration : '';
        if (decl.includes('numberInvalid')) {
          return { result: { value: { status: 'error', message: 'read-only field' } } };
        }
      }
      return undefined;
    },
  });
  await assert.rejects(
    () => fill(nonEditable.ctx, '#readonly', 'abc'),
    (error: Error & { code?: string }) => error.code === 'TARGET_NOT_FILLABLE',
  );
});

test('waits：waitForURL / waitForSelector / waitForFunction 超时与弹窗透传行为正确', async () => {
  const h = createFakePageContext({ url: 'https://example.test/start' });
  setTimeout(() => h.setUrl('https://example.test/done'), 40);
  const done = await waitForURL(h.ctx, { regex: '\\/done$' }, { timeoutMs: 1000 });
  assert.equal(done.url, 'https://example.test/done');

  const attached = await waitForSelector(h.ctx, '#ok', { state: 'attached', timeoutMs: 200 });
  assert.deepEqual(attached, {});

  const hiddenHarness = createFakePageContext({
    onSend: async (method) => {
      if (method === 'Runtime.callFunctionOn') return { result: { value: false } };
      return undefined;
    },
  });
  await assert.rejects(
    () => waitForSelector(hiddenHarness.ctx, '#invisible', { state: 'visible', timeoutMs: 80 }),
    (error: Error & { code?: string }) => error.code === 'TIMEOUT',
  );

  // DIALOG_OPEN 在 waitForFunction 内必须立刻透传，不能吞成 TIMEOUT
  h.setDialog({ type: 'alert', message: 'hi', url: 'https://example.test/done' });
  await assert.rejects(
    () => waitForFunction(h.ctx, '() => window.ready', undefined, { timeoutMs: 500, polling: 20 }),
    (error: Error & { code?: string }) => error.code === 'DIALOG_OPEN',
  );
});

test('screenshot：--annotate 无论成功失败都清理标注层，且 CDP 超时可兜底 Electron capturePage', async () => {
  const fallbackPng = Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
    'hex',
  );

  const annotateHarness = createFakePageContext({
    onSend: async (method) => {
      if (method === 'DOM.getDocument') return { root: { nodeId: 1, backendNodeId: 1 } };
      if (method === 'Accessibility.getFullAXTree') {
        return {
          nodes: [{ nodeId: '1', role: { value: 'button' }, name: { value: 'Go' }, backendDOMNodeId: 100 }],
        };
      }
      if (method === 'Page.captureScreenshot') throw new Error('cdp capture failed');
      return undefined;
    },
    capturedPng: fallbackPng,
  });

  const shot = await screenshot(annotateHarness.ctx, { annotate: true, encoding: 'base64' });
  assert.equal(shot.source, 'electron');
  assert.equal(shot.format, 'png');
  assert.equal(shot.annotations?.length, 1);
  assert.ok(
    annotateHarness.cdpCalls.some(
      (c) => c.method === 'Runtime.evaluate' && String(c.params?.expression).includes('__warren_annotate_layer'),
    ),
  );
  assert.ok(
    annotateHarness.cdpCalls.some(
      (c) =>
        c.method === 'Runtime.evaluate' &&
        String(c.params?.expression).includes("getElementById('__warren_annotate_layer')?.remove()"),
    ),
  );
});

void test('snapshotWithMeta 锁定 DOM 补盲（密码脱敏/URL/cursor/viewport）与 boxes/locator/actions 语义', async () => {
  const { invalidateAxTreeCache } = await import('../src/main/browser/ax-tree.ts');
  const { snapshotWithMeta } = await import('../src/main/browser/snapshot.ts');
  const h = createFakePageContext({
    onSend: async (method, params) => {
      if (method === 'Page.getFrameTree') {
        return { frameTree: { frame: { id: 'f-main', loaderId: 'l-1', url: 'https://example.test/app' } } };
      }
      if (method === 'Accessibility.getFullAXTree') {
        return {
          nodes: [
            { nodeId: '1', role: { value: 'RootWebArea' }, name: { value: 'App' }, childIds: ['2', '3'] },
            {
              nodeId: '2',
              role: { value: 'textbox' },
              name: { value: 'Password' },
              value: { value: 'raw-pw' },
              backendDOMNodeId: 10,
            },
            { nodeId: '3', role: { value: 'link' }, name: { value: 'Docs' }, backendDOMNodeId: 11 },
          ],
        };
      }
      if (method === 'Runtime.evaluate' && String(params?.expression).includes('passwordIndices')) {
        return { result: { objectId: 'bundle-1' } };
      }
      if (method === 'Runtime.getProperties' && params?.objectId === 'bundle-1') {
        return {
          result: [
            {
              name: 'meta',
              value: {
                value: JSON.stringify({
                  passwordIndices: [0],
                  hiddenGhostIndices: [],
                  urls: { 1: 'https://docs.example.test' },
                  extras: [{ idx: 2, role: 'clickable', name: 'Tile', cursorInteractive: true }],
                  boxes: { 2: { x: 1, y: 2, width: 30, height: 20 } },
                  viewport: {
                    width: 1280,
                    height: 800,
                    scrollX: 0,
                    scrollY: 0,
                    scrollWidth: 1280,
                    scrollHeight: 800,
                    abovePx: 0,
                    belowPx: 0,
                    scrollPercentY: 100,
                  },
                }),
              },
            },
            { name: 'elements', value: { objectId: 'els-1' } },
          ],
        };
      }
      if (method === 'Runtime.getProperties' && params?.objectId === 'els-1') {
        return {
          result: [
            { name: '0', value: { objectId: 'el-0' } },
            { name: '1', value: { objectId: 'el-1' } },
            { name: '2', value: { objectId: 'el-2' } },
          ],
        };
      }
      if (method === 'DOM.describeNode') {
        const oid = typeof params?.objectId === 'string' ? params.objectId : '';
        const bid = oid === 'el-0' ? 10 : oid === 'el-1' ? 11 : 12;
        return { node: { backendNodeId: bid } };
      }
      return undefined;
    },
  });

  invalidateAxTreeCache(h.ctx.wc.id);
  const res = await snapshotWithMeta(h.ctx, {
    urls: true,
    includeCursor: true,
    boxes: true,
    includeStableLocator: true,
    includeActionMarks: true,
  });
  const pw = res.nodes.find((n) => n.name === 'Password');
  assert.equal(pw?.sensitive, true);
  assert.equal(pw?.value, '••••••••');
  const link = res.nodes.find((n) => n.name === 'Docs');
  assert.equal(link?.url, 'https://docs.example.test');
  assert.equal(link?.locator, 'loc=role:link[name="Docs"]');
  assert.deepEqual(link?.actions, ['click', 'focus']);
  const extra = res.nodes.find((n) => n.name === 'Tile');
  assert.equal(extra?.cursorInteractive, true);
  assert.deepEqual(extra?.box, { x: 1, y: 2, width: 30, height: 20 });
  assert.equal(res.viewport?.width, 1280);
});
