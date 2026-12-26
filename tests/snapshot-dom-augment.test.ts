import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import type { PageContext } from '../src/main/browser/ctx.ts';
import { augmentFrameWithDom } from '../src/main/browser/snapshot-dom-augment.ts';

interface FakeEl {
  nodeType: number;
  tagName: string;
  id: string;
  className: string;
  innerText: string;
  textContent: string;
  children: FakeEl[];
  attrs: Record<string, string>;
  style: Record<string, string>;
  rect: { x: number; y: number; width: number; height: number };
  onclick: (() => void) | null;
  ondrop: null;
  isContentEditable: boolean;
  shadowRoot: null;
  contentDocument: null;
  getAttribute: (k: string) => string | null;
  hasAttribute: (k: string) => boolean;
  getBoundingClientRect: () => { x: number; y: number; width: number; height: number };
  querySelector: (sel: string) => FakeEl | null;
  querySelectorAll: (sel: string) => FakeEl[];
  contains: (other: FakeEl) => boolean;
  closest: () => null;
}

function makeEl(
  tagName: string,
  opts: {
    id?: string;
    className?: string;
    text?: string;
    attrs?: Record<string, string>;
    style?: Record<string, string>;
    rect?: { x: number; y: number; width: number; height: number };
    onclick?: boolean;
    children?: FakeEl[];
  } = {},
): FakeEl {
  const attrs = opts.attrs ?? {};
  const children = opts.children ?? [];
  const collectAll = (list: FakeEl[]): FakeEl[] => {
    const out: FakeEl[] = [];
    for (const c of list) {
      out.push(c);
      out.push(...collectAll(c.children));
    }
    return out;
  };
  const self: FakeEl = {
    nodeType: 1,
    tagName: tagName.toUpperCase(),
    id: opts.id ?? attrs.id ?? '',
    className: opts.className ?? attrs.class ?? '',
    innerText: opts.text ?? '',
    textContent: opts.text ?? '',
    children,
    attrs,
    style: opts.style ?? {},
    rect: opts.rect ?? { x: 10, y: 10, width: 120, height: 24 },
    onclick: opts.onclick ? () => {} : null,
    ondrop: null,
    isContentEditable: false,
    shadowRoot: null,
    contentDocument: null,
    getAttribute: (k) => (Object.hasOwn(attrs, k) ? attrs[k]! : null),
    hasAttribute: (k) => Object.hasOwn(attrs, k),
    getBoundingClientRect: () => self.rect,
    querySelector: (sel) => {
      const want = sel.split(',').map((s) => s.trim().toLowerCase());
      return collectAll(children).find((c) => want.includes(c.tagName.toLowerCase())) ?? null;
    },
    querySelectorAll: () => collectAll(children),
    contains: (other) => other === self || collectAll(children).includes(other),
    closest: () => null,
  };
  if (!opts.text && children.length > 0) {
    const joined = children
      .map((c) => c.innerText)
      .filter(Boolean)
      .join(' ');
    self.innerText = joined;
    self.textContent = joined;
  }
  return self;
}

async function runAugmentOnTree(elements: FakeEl[]) {
  let capturedExtras: Array<{ idx: number; role: string; name: string; cursorInteractive?: boolean }> = [];
  const doc = {
    documentElement: { scrollWidth: 1280, scrollHeight: 800, clientWidth: 1280, clientHeight: 800 },
    querySelectorAll: () => elements,
  };
  const sandbox = {
    document: doc,
    innerWidth: 1280,
    innerHeight: 800,
    scrollX: 0,
    scrollY: 0,
    Element: function DummyElement() {},
    getComputedStyle: (el: FakeEl) => ({
      display: el.style.display ?? 'block',
      visibility: el.style.visibility ?? 'visible',
      opacity: el.style.opacity ?? '1',
      cursor: el.style.cursor ?? 'auto',
      backgroundImage: el.style.backgroundImage ?? 'none',
      content: 'none',
    }),
  };
  let bundle: { elements: FakeEl[]; meta: string } | null = null;
  const ctx = {
    wc: { isDestroyed: () => false },
    sendOn: async (_sid: string | undefined, method: string, params?: Record<string, unknown>) => {
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main' } } };
      if (method === 'Page.createIsolatedWorld') return { executionContextId: 7 };
      if (method === 'Runtime.evaluate') {
        const expr = typeof params?.expression === 'string' ? params.expression : '';
        bundle = vm.runInNewContext(expr, sandbox) as {
          elements: FakeEl[];
          meta: string;
        };
        const parsed = JSON.parse(bundle.meta) as {
          extras: Array<{ idx: number; role: string; name: string; cursorInteractive?: boolean }>;
        };
        capturedExtras = parsed.extras;
        return { result: { objectId: 'bundle-1' } };
      }
      if (method === 'Runtime.getProperties') {
        if (params?.objectId === 'bundle-1') {
          return {
            result: [
              { name: 'meta', value: { value: bundle?.meta } },
              { name: 'elements', value: { objectId: 'els-1' } },
            ],
          };
        }
        return {
          result: (bundle?.elements ?? []).map((_el, idx) => ({
            name: String(idx),
            value: { objectId: `el-${idx}` },
          })),
        };
      }
      if (method === 'DOM.describeNode') {
        const oid = typeof params?.objectId === 'string' ? params.objectId : '';
        const idx = Number(oid.replace('el-', ''));
        return { node: { backendNodeId: 100 + idx } };
      }
      return {};
    },
  } as unknown as PageContext;

  const res = await augmentFrameWithDom(ctx, [], { includeCursor: true, frameId: 'main' });
  return { nodes: res.nodes, rawExtras: capturedExtras };
}

void test('snapshot-dom-augment 剔除多子项聚合容器，保留独立叶选项并去重父子同文重叠框', async () => {
  const leaf1 = makeEl('div', {
    className: 'ui-menu-item-wrapper',
    text: 'Pakistan',
    style: { cursor: 'pointer' },
    rect: { x: 10, y: 40, width: 180, height: 24 },
  });
  const li1 = makeEl('li', {
    className: 'ui-menu-item',
    text: 'Pakistan',
    style: { cursor: 'pointer' },
    onclick: true,
    rect: { x: 10, y: 40, width: 180, height: 24 },
    children: [leaf1],
  });
  const leaf2 = makeEl('li', {
    className: 'ui-menu-item',
    text: 'Palau',
    style: { cursor: 'pointer' },
    onclick: true,
    rect: { x: 10, y: 66, width: 180, height: 24 },
  });
  const ul = makeEl('ul', {
    className: 'ui-menu',
    attrs: { tabindex: '0' },
    rect: { x: 10, y: 40, width: 200, height: 60 },
    children: [li1, leaf2],
  });
  const { rawExtras } = await runAugmentOnTree([ul, li1, leaf1, leaf2]);
  assert.deepEqual(
    rawExtras.map((e) => e.name),
    ['Pakistan', 'Palau'],
  );
});

void test('snapshot-dom-augment 剔除包裹原生按钮的同文 pointer 外壳，且不误杀带无文本图标按钮的单行邮件项', async () => {
  const nativeBtn = makeEl('button', {
    text: 'Save Item',
    rect: { x: 12, y: 12, width: 100, height: 32 },
  });
  const wrapperDiv = makeEl('div', {
    style: { cursor: 'pointer' },
    rect: { x: 8, y: 8, width: 200, height: 40 },
    children: [nativeBtn],
  });
  const starIconBtn = makeEl('button', {
    text: '',
    rect: { x: 180, y: 60, width: 16, height: 16 },
  });
  const emailSender = makeEl('span', {
    text: 'Alice',
    style: { cursor: 'pointer' },
    rect: { x: 20, y: 60, width: 60, height: 20 },
  });
  const emailSubject = makeEl('span', {
    text: 'Invoice',
    style: { cursor: 'pointer' },
    rect: { x: 84, y: 60, width: 90, height: 20 },
  });
  const emailRow = makeEl('div', {
    className: 'email-thread',
    text: 'Alice Invoice',
    style: { cursor: 'pointer' },
    onclick: true,
    rect: { x: 10, y: 56, width: 220, height: 28 },
    children: [emailSender, emailSubject, starIconBtn],
  });

  const { rawExtras } = await runAugmentOnTree([
    wrapperDiv,
    nativeBtn,
    emailRow,
    emailSender,
    emailSubject,
    starIconBtn,
  ]);
  assert.equal(
    rawExtras.some((e) => e.name === 'Save Item'),
    false,
  );
  assert.equal(
    rawExtras.some((e) => e.name === 'Alice Invoice'),
    true,
  );
});
