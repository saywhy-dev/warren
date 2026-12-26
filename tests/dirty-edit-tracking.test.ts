import assert from 'node:assert/strict';
import test from 'node:test';
import type { PageContext } from '../src/main/browser/ctx.ts';
import { keyboardInsert, keyboardPaste, keyboardPress, keyboardType } from '../src/main/browser/keymouse.ts';
import { emptyPending } from '../src/main/browser/page-helpers.ts';

function makeKeyCtx() {
  let dirtyCount = 0;
  const sent: Array<{ method: string; params: Record<string, unknown> }> = [];
  const ctx: PageContext = {
    wc: { id: 1, getZoomFactor: () => 1 } as never,
    send: async () => ({}) as never,
    sendOn: async () => ({}) as never,
    childSessions: () => [],
    sendInput: async (method, params) => {
      sent.push({ method, params });
    },
    refs: {} as never,
    backendIdFor: async () => 1,
    frameOf: async () => undefined,
    downloadById: () => null,
    pending: emptyPending(),
    tabIndex: () => 0,
    lastActivityAt: () => 0,
    record: () => {},
    onEditDirty: () => {
      dirtyCount += 1;
    },
  };
  return { ctx, sent, getDirtyCount: () => dirtyCount };
}

void test('keyboardType / keyboardInsert / keyboardPaste 与可编辑按键均触发 onEditDirty (CF-P1-15)', async () => {
  const { ctx, getDirtyCount } = makeKeyCtx();
  await keyboardType(ctx, 'hello');
  assert.equal(getDirtyCount(), 1);
  await keyboardInsert(ctx, 'world');
  assert.equal(getDirtyCount(), 2);
  await keyboardPaste(ctx, 'clip');
  assert.equal(getDirtyCount(), 3);
  await keyboardPress(ctx, 'Backspace');
  assert.equal(getDirtyCount(), 4);
  await keyboardPress(ctx, 'a');
  assert.equal(getDirtyCount(), 5);
  await keyboardPress(ctx, 'ArrowDown');
  await keyboardPress(ctx, 'Escape');
  assert.equal(getDirtyCount(), 5, '非编辑导航键不应误标脏');
});
