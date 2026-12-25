import test from 'node:test';
import assert from 'node:assert/strict';
import type { BaseWindow, WebContentsView } from 'electron';
import { WindowLayerManager } from '../src/main/ui/layer-manager.ts';
import {
  LAYER_SLOTS,
  LayerOrderModel,
  canEnterSpaceSplit,
  resolveShieldBounds,
  resolveSpaceContainer,
  shouldAttachSecondaryOnTabCreate,
  shouldClearPageSecondaryOnStop,
  shouldExitSplitForDevTools,
  shouldSwitchSpaceForDevTools,
} from '../src/main/ui/layer-order.ts';

test('LayerOrderModel 严格保持 7 层固定栈顺序', () => {
  const model = new LayerOrderModel<string>();
  assert.deepEqual([...LAYER_SLOTS], ['below', 'page', 'pageSecondary', 'devtools', 'shield', 'splitter', 'overlay']);

  model.setSlot('overlay', 'V_OVERLAY');
  model.setSlot('below', 'V_BELOW');
  model.setSlot('splitter', 'V_SPLITTER');
  model.setSlot('pageSecondary', 'V_PAGE_SECONDARY');
  model.setSlot('shield', 'V_SHIELD');
  model.setSlot('page', 'V_PAGE');
  model.setSlot('devtools', 'V_DEVTOOLS');

  assert.deepEqual(model.orderedViews(), [
    'V_BELOW',
    'V_PAGE',
    'V_PAGE_SECONDARY',
    'V_DEVTOOLS',
    'V_SHIELD',
    'V_SPLITTER',
    'V_OVERLAY',
  ]);
  assert.equal(
    model.isInOrder(['V_BELOW', 'V_PAGE', 'V_PAGE_SECONDARY', 'V_DEVTOOLS', 'V_SHIELD', 'V_SPLITTER', 'V_OVERLAY']),
    true,
  );
  assert.equal(
    model.isInOrder(['V_BELOW', 'V_PAGE_SECONDARY', 'V_PAGE', 'V_DEVTOOLS', 'V_SHIELD', 'V_SPLITTER', 'V_OVERLAY']),
    false,
  );
  assert.equal(
    model.isInOrder(['V_BELOW', 'V_SHIELD', 'V_PAGE', 'V_PAGE_SECONDARY', 'V_DEVTOOLS', 'V_SPLITTER', 'V_OVERLAY']),
    false,
  );
});

test('LayerOrderModel 支持同视图升槽位去重并清理旧槽（含 pageSecondary）', () => {
  const model = new LayerOrderModel<string>();
  model.setSlot('below', 'TAB_1');
  model.setSlot('page', 'TAB_1');
  model.setSlot('pageSecondary', 'TAB_1');
  assert.deepEqual(model.orderedViews(), ['TAB_1']);

  model.setSlot('below', undefined);
  model.setSlot('page', undefined);
  assert.deepEqual(model.orderedViews(), ['TAB_1']);
  assert.equal(model.snapshot().page.attached, false);
  assert.equal(model.snapshot().pageSecondary.attached, true);
  assert.equal(model.snapshot().pageSecondary.visible, true);

  model.setSlot('pageSecondary', undefined);
  assert.deepEqual(model.orderedViews(), []);
  assert.equal(model.snapshot().pageSecondary.attached, false);
  assert.equal(model.snapshot().pageSecondary.visible, false);
});

test('LayerOrderModel snapshot 返回全部 7 槽且只报告已挂载且可见的槽位', () => {
  const model = new LayerOrderModel<string>();
  model.setSlot('page', 'P1');
  model.setSlot('pageSecondary', 'P2');
  model.setVisible('page', true);
  model.setVisible('overlay', true);
  const snap = model.snapshot();
  assert.deepEqual(Object.keys(snap), ['below', 'page', 'pageSecondary', 'devtools', 'shield', 'splitter', 'overlay']);
  assert.equal(snap.page.attached, true);
  assert.equal(snap.page.visible, true);
  assert.equal(snap.pageSecondary.attached, true);
  assert.equal(snap.pageSecondary.visible, true);
  assert.equal(snap.overlay.attached, false);
  assert.equal(snap.overlay.visible, false);
});

test('WindowLayerManager 插入 below 槽位时直接插到 index 0，不摘除重挂正在显示的 page', () => {
  const makeView = (name: string) => {
    const view = {
      name,
      bounds: undefined as unknown,
      visible: false,
      webContents: { isDestroyed: () => false },
      setBounds(b: unknown) {
        this.bounds = b;
      },
      setVisible(v: boolean) {
        this.visible = v;
      },
      setBorderRadius() {},
    };
    return view as unknown as WebContentsView & { name: string; bounds: unknown; visible: boolean };
  };

  const children: WebContentsView[] = [];
  const removed: WebContentsView[] = [];
  const added: Array<{ view: WebContentsView; index?: number }> = [];
  const fakeWindow = {
    contentView: {
      children,
      addChildView(view: WebContentsView, index?: number) {
        added.push({ view, index });
        if (typeof index === 'number') children.splice(index, 0, view);
        else children.push(view);
      },
      removeChildView(view: WebContentsView) {
        removed.push(view);
        const idx = children.indexOf(view);
        if (idx >= 0) children.splice(idx, 1);
      },
    },
  } as unknown as BaseWindow;

  const layers = new WindowLayerManager(fakeWindow);
  const pageView = makeView('page');
  const belowView = makeView('below');

  const pageRect = { x: 319, y: 134, width: 1114, height: 780 };
  layers.setSlot('page', pageView, { visible: true, bounds: pageRect });
  removed.length = 0;
  added.length = 0;

  layers.setSlot('below', belowView, { visible: true, bounds: pageRect });
  assert.deepEqual(children, [belowView, pageView]);
  assert.equal(removed.length, 0, '挂载 below 不应摘除正在显示的 page 视图');
  assert.equal(added.length, 1);
  assert.equal(added[0]?.index, 0);
  assert.deepEqual(belowView.bounds, pageRect);
});

test('WindowLayerManager 对 pageSecondary 同步应用与更新圆角', () => {
  const radii: Record<string, number[]> = { page: [], pageSecondary: [] };
  const makeView = (name: 'page' | 'pageSecondary') =>
    ({
      webContents: { isDestroyed: () => false },
      setBounds() {},
      setVisible() {},
      setBorderRadius(r: number) {
        radii[name].push(r);
      },
    }) as unknown as WebContentsView;

  const children: WebContentsView[] = [];
  const fakeWindow = {
    contentView: {
      children,
      addChildView(view: WebContentsView) {
        children.push(view);
      },
      removeChildView(view: WebContentsView) {
        const idx = children.indexOf(view);
        if (idx >= 0) children.splice(idx, 1);
      },
    },
  } as unknown as BaseWindow;

  const layers = new WindowLayerManager(fakeWindow, 10);
  const primary = makeView('page');
  const secondary = makeView('pageSecondary');
  layers.setSlot('page', primary, { visible: true, bounds: { x: 0, y: 0, width: 500, height: 400 } });
  layers.setSlot('pageSecondary', secondary, { visible: true, bounds: { x: 506, y: 0, width: 500, height: 400 } });
  assert.deepEqual(radii.page, [10]);
  assert.deepEqual(radii.pageSecondary, [10]);

  layers.setPageRadius(0);
  assert.deepEqual(radii.page, [10, 0]);
  assert.deepEqual(radii.pageSecondary, [10, 0]);
  assert.deepEqual(children, [primary, secondary]);
});

test('双槽纯调度策略覆盖槽位容器、护盾锁右槽、非选中停机隔离、DevTools 门控与 Agent 懒建挂载', () => {
  const singleContainer = { x: 240, y: 120, width: 1100, height: 740 };
  const splitRects = {
    primary: { x: 240, y: 120, width: 547, height: 740 },
    secondary: { x: 793, y: 120, width: 547, height: 740 },
  };

  // P1-1 & P1-3：双面态下 person / agent 容器与护盾矩形严格隔离，单面态回落 singleContainer
  assert.deepEqual(
    resolveSpaceContainer({ splitActive: true, space: 'person', singleContainer, splitRects }),
    splitRects.primary,
  );
  assert.deepEqual(
    resolveSpaceContainer({ splitActive: true, space: 'agent', singleContainer, splitRects }),
    splitRects.secondary,
  );
  assert.deepEqual(
    resolveSpaceContainer({ splitActive: false, space: 'person', singleContainer, splitRects }),
    singleContainer,
  );
  assert.deepEqual(
    resolveShieldBounds({ splitActive: true, singleBounds: splitRects.primary, splitRects }),
    splitRects.secondary,
  );
  assert.deepEqual(
    resolveShieldBounds({ splitActive: false, singleBounds: singleContainer, splitRects }),
    singleContainer,
  );

  // P1-2：非选中环境停机/休眠/删除绝不清全局 pageSecondary
  assert.equal(shouldClearPageSecondaryOnStop({ stoppedEnvId: 'beta', selectedEnvId: 'alpha' }), false);
  assert.equal(shouldClearPageSecondaryOnStop({ stoppedEnvId: 'alpha', selectedEnvId: undefined }), false);
  assert.equal(shouldClearPageSecondaryOnStop({ stoppedEnvId: 'alpha', selectedEnvId: 'alpha' }), true);

  // P1-4：双面态且选中环境的 Agent 槽新建首个标签时立即挂载 pageSecondary
  assert.equal(
    shouldAttachSecondaryOnTabCreate({ envId: 'alpha', selectedEnvId: 'alpha', layoutMode: 'split', space: 'agent' }),
    true,
  );
  assert.equal(
    shouldAttachSecondaryOnTabCreate({ envId: 'alpha', selectedEnvId: 'alpha', layoutMode: 'split', space: 'person' }),
    false,
  );
  assert.equal(
    shouldAttachSecondaryOnTabCreate({ envId: 'beta', selectedEnvId: 'alpha', layoutMode: 'split', space: 'agent' }),
    false,
  );
  assert.equal(
    shouldAttachSecondaryOnTabCreate({ envId: 'alpha', selectedEnvId: 'alpha', layoutMode: 'single', space: 'agent' }),
    false,
  );

  // P1-5：无选中运行中环境或存在停靠 DevTools（含 right/bottom）时禁止进入 split
  assert.equal(canEnterSpaceSplit({ selectedEnvId: undefined, hasSpaces: false, devToolsDocked: false }), false);
  assert.equal(canEnterSpaceSplit({ selectedEnvId: 'alpha', hasSpaces: false, devToolsDocked: false }), false);
  assert.equal(canEnterSpaceSplit({ selectedEnvId: 'alpha', hasSpaces: true, devToolsDocked: true }), false);
  assert.equal(canEnterSpaceSplit({ selectedEnvId: 'alpha', hasSpaces: true, devToolsDocked: false }), true);

  // P1-A：双面态 detach 独立窗口 DevTools 检查非激活侧绝不调用 selectSpace 拆双面
  assert.equal(
    shouldSwitchSpaceForDevTools({
      isSplit: true,
      effectiveDock: 'detach',
      activeSpace: 'person',
      targetSpace: 'agent',
    }),
    false,
  );
  assert.equal(
    shouldSwitchSpaceForDevTools({
      isSplit: true,
      effectiveDock: 'right',
      activeSpace: 'person',
      targetSpace: 'agent',
    }),
    true,
  );
  assert.equal(
    shouldSwitchSpaceForDevTools({
      isSplit: false,
      effectiveDock: 'detach',
      activeSpace: 'person',
      targetSpace: 'agent',
    }),
    true,
  );

  // 目标标签无效或 detach 模式绝不拆双面
  assert.equal(shouldExitSplitForDevTools({ isSplit: true, effectiveDock: 'right', hasValidTarget: false }), false);
  assert.equal(shouldExitSplitForDevTools({ isSplit: true, effectiveDock: 'detach', hasValidTarget: true }), false);
  assert.equal(shouldExitSplitForDevTools({ isSplit: true, effectiveDock: 'bottom', hasValidTarget: true }), true);
  assert.equal(shouldExitSplitForDevTools({ isSplit: false, effectiveDock: 'right', hasValidTarget: true }), false);
});
