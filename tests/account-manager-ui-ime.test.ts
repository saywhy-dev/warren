import test from 'node:test';
import assert from 'node:assert/strict';
import { createAccountUiContext } from '../plugins/account-manager/ui/shared.js';

function makeStubApp() {
  return {
    h: () => null,
    React: {
      useCallback: (fn: unknown) => fn,
      useEffect: () => {},
      useRef: (v: unknown) => ({ current: v }),
      useState: (v: unknown) => [typeof v === 'function' ? (v as () => unknown)() : v, () => {}],
    },
    ui: {},
    rpc: { call: async () => ({}) },
    host: {},
    shell: { notify: () => {} },
    useSignal: () => {},
  };
}

void test('CF-P1-18: guardImeFormKeyDown 在 IME 合成态拦截 Enter/Escape 并调用 preventDefault + stopPropagation', () => {
  const ctx = createAccountUiContext(makeStubApp()) as {
    guardImeFormKeyDown: (ev: {
      key?: string;
      isComposing?: boolean;
      keyCode?: number;
      preventDefault: () => void;
      stopPropagation: () => void;
    }) => boolean;
  };

  for (const imeProps of [{ isComposing: true }, { keyCode: 229 }]) {
    for (const key of ['Enter', 'Escape']) {
      let prevented = false;
      let stopped = false;
      const handled = ctx.guardImeFormKeyDown({
        ...imeProps,
        key,
        preventDefault: () => {
          prevented = true;
        },
        stopPropagation: () => {
          stopped = true;
        },
      });
      assert.equal(handled, true);
      assert.equal(prevented, true);
      assert.equal(stopped, true);
    }
  }

  let normalPrevented = false;
  let normalStopped = false;
  const normalHandled = ctx.guardImeFormKeyDown({
    key: 'Enter',
    isComposing: false,
    keyCode: 13,
    preventDefault: () => {
      normalPrevented = true;
    },
    stopPropagation: () => {
      normalStopped = true;
    },
  });
  assert.equal(normalHandled, false);
  assert.equal(normalPrevented, false);
  assert.equal(normalStopped, false);
});
