import test from 'node:test';
import assert from 'node:assert/strict';
import {
  COMPACT_STAGE_WIDTH_THRESHOLD,
  MAIN_STAGE_MIN_WIDTH,
  MIN_PAGE_WIDTH_FOR_DUAL_RIGHT,
  computeBottomVerticalBudget,
  computeThreeColumnHorizontalBudget,
  shouldExcludeRightPanels,
} from '../src/renderer/state/workbench-layout.ts';
import {
  getNavigationSnapshot,
  openEnvironments,
  openPluginPage,
  openSettings,
  setInspectorDock,
  setInspectorOpen,
  setInspectorTab,
  toggleSettings,
} from '../src/renderer/state/navigation-store.ts';
import { ENV_IDENTITY_HUES, getEnvIdentity } from '../src/renderer/lib/env-identity.ts';
import { getPluginBrand } from '../src/renderer/lib/plugin-brand.ts';

test('shouldExcludeRightPanels：检查器底部停靠（含默认未传）与 DevTools bottom/detach 均和平共存', () => {
  assert.equal(
    shouldExcludeRightPanels({
      stageContainerWidth: 900,
      inspectorWidth: 360,
      devToolsDock: 'right',
      devToolsSize: 420,
    }),
    false,
  );
  assert.equal(
    shouldExcludeRightPanels({
      stageContainerWidth: 720,
      inspectorWidth: 360,
      inspectorDock: 'bottom',
      devToolsDock: 'right',
      devToolsSize: 420,
    }),
    false,
  );
  assert.equal(
    shouldExcludeRightPanels({
      stageContainerWidth: 900,
      inspectorWidth: 360,
      inspectorDock: 'right',
      devToolsDock: 'bottom',
      devToolsSize: 420,
    }),
    false,
  );
  assert.equal(
    shouldExcludeRightPanels({
      stageContainerWidth: 900,
      inspectorWidth: 360,
      inspectorDock: 'right',
      devToolsDock: 'detach',
      devToolsSize: 420,
    }),
    false,
  );
});

test('shouldExcludeRightPanels：仅右-右停靠且宽度不足或非法时互斥，超宽屏可并存', () => {
  assert.equal(
    shouldExcludeRightPanels({
      stageContainerWidth: 0,
      inspectorWidth: 360,
      inspectorDock: 'right',
      devToolsDock: 'right',
      devToolsSize: 420,
    }),
    true,
  );
  assert.equal(
    shouldExcludeRightPanels({
      stageContainerWidth: Number.NaN,
      inspectorWidth: 360,
      inspectorDock: 'right',
      devToolsDock: 'right',
      devToolsSize: 420,
    }),
    true,
  );
  assert.equal(
    shouldExcludeRightPanels({
      stageContainerWidth: COMPACT_STAGE_WIDTH_THRESHOLD - 1,
      inspectorWidth: 300,
      inspectorDock: 'right',
      devToolsDock: 'right',
      devToolsSize: 300,
    }),
    true,
  );
  assert.equal(
    shouldExcludeRightPanels({
      stageContainerWidth: 1200,
      inspectorWidth: 360,
      inspectorDock: 'right',
      devToolsDock: 'right',
      devToolsSize: 420,
    }),
    true,
  );
  assert.equal(
    shouldExcludeRightPanels({
      stageContainerWidth: 360 + 420 + MIN_PAGE_WIDTH_FOR_DUAL_RIGHT,
      inspectorWidth: 360,
      inspectorDock: 'right',
      devToolsDock: 'right',
      devToolsSize: 420,
    }),
    false,
  );
});

test('navigation-store：全局设置、插件页切换、检查器停靠态及返回环境状态流转清晰', () => {
  openEnvironments();
  assert.equal(getNavigationSnapshot().route, 'environments');

  openSettings('plugins');
  assert.equal(getNavigationSnapshot().route, 'settings');
  assert.equal(getNavigationSnapshot().settingsSection, 'plugins');

  // 再次 toggle 同一分节回到环境页
  toggleSettings('plugins');
  assert.equal(getNavigationSnapshot().route, 'environments');

  openPluginPage('com.warren.whistle', 'proxy');
  assert.equal(getNavigationSnapshot().route, 'pluginPage');
  assert.deepEqual(getNavigationSnapshot().requestedPage, {
    pluginId: 'com.warren.whistle',
    surfaceId: 'proxy',
  });

  openEnvironments();
  assert.equal(getNavigationSnapshot().route, 'environments');
  assert.equal(getNavigationSnapshot().requestedPage, undefined);

  assert.equal(getNavigationSnapshot().inspectorDock, 'bottom');
  setInspectorDock('right');
  assert.equal(getNavigationSnapshot().inspectorDock, 'right');
  setInspectorDock('bottom');
  assert.equal(getNavigationSnapshot().inspectorDock, 'bottom');

  setInspectorOpen(true);
  setInspectorTab('rules');
  assert.equal(getNavigationSnapshot().inspectorOpen, true);
  assert.equal(getNavigationSnapshot().inspectorTab, 'rules');
  setInspectorOpen(false);
});

test('env-identity：隔离环境色标映射确定且常见名称分散在不同色相，且不劈裂 Emoji/ZWJ 字素簇', () => {
  const a1 = getEnvIdentity('env-cap', 'cap');
  const a2 = getEnvIdentity('env-cap', 'cap');
  assert.deepEqual(a1, a2);
  assert.equal(a1.initial, 'C');
  assert.ok((ENV_IDENTITY_HUES as readonly number[]).includes(a1.hue));
  assert.equal(getEnvIdentity('env-cn', '测试环境').initial, '测');
  assert.equal(getEnvIdentity('env-emoji', '👨‍👩‍👧‍👦 家庭号').initial, '👨‍👩‍👧‍👦');
  assert.equal(getEnvIdentity('env-flag', '🇨🇳 国区').initial, '🇨🇳');
  assert.equal(getEnvIdentity('env-vs', '⚡️ 极速').initial, '⚡️');
  assert.equal(getEnvIdentity('env-empty', '   ').initial, '?');
  const hues = new Set(
    ['cap', 'dev-proxy', 'staging-ops', 'verify-stopped-cta'].map((id) => getEnvIdentity(id, id).hue),
  );
  assert.ok(hues.size >= 3, `expected >= 3 distinct hues, got ${[...hues].join(',')}`);
});

test('workbench-layout：MAIN_STAGE_MIN_WIDTH 保障 1024px 三栏最小舞台宽', () => {
  assert.equal(MAIN_STAGE_MIN_WIDTH, 420);

  // 1024px 展开侧栏 (232) + 右侧面板申请 420 → 夹紧右侧面板到 372，主舞台守住 420px
  const at1024 = computeThreeColumnHorizontalBudget({
    windowWidth: 1024,
    sidebarWidth: 232,
    rightPanelWidth: 420,
    minRightPanelWidth: 280,
  });
  assert.equal(at1024.stageWidth, 420);
  assert.equal(at1024.rightPanelWidth, 372);
  assert.equal(at1024.fitsWithoutOverflow, true);

  // 1024px 紧凑侧栏 (62) + 右侧面板 360 → 舞台宽 602px，无溢出
  const compact1024 = computeThreeColumnHorizontalBudget({
    windowWidth: 1024,
    sidebarWidth: 62,
    rightPanelWidth: 360,
    minRightPanelWidth: 280,
  });
  assert.equal(compact1024.stageWidth, 602);
  assert.equal(compact1024.rightPanelWidth, 360);
  assert.equal(compact1024.fitsWithoutOverflow, true);

  // 极窄窗口下右栏被压低于最小宽时显式报告溢出，同时仍优先保护舞台宽度
  const narrow = computeThreeColumnHorizontalBudget({
    windowWidth: 760,
    sidebarWidth: 232,
    rightPanelWidth: 320,
    minRightPanelWidth: 280,
  });
  assert.equal(narrow.stageWidth, 420);
  assert.equal(narrow.rightPanelWidth, 108);
  assert.equal(narrow.fitsWithoutOverflow, false);
});

test('workbench-layout：底部检查器 + 底部 DevTools 共享垂直预算保护网页可视区不塌陷', () => {
  // 仅底部检查器
  const onlyInspector = computeBottomVerticalBudget({
    stageContainerHeight: 720,
    inspectorOpen: true,
    inspectorDock: 'bottom',
    inspectorHeight: 300,
    devToolsOpen: false,
    devToolsDock: 'right',
    devToolsHeight: 320,
  });
  assert.deepEqual(onlyInspector, { pageHeight: 420, inspectorHeight: 300, devToolsHeight: 0, overflow: false });

  // 双底栏空间充裕：各自拿到完整申请高度
  const dualRoomy = computeBottomVerticalBudget({
    stageContainerHeight: 900,
    inspectorOpen: true,
    inspectorDock: 'bottom',
    inspectorHeight: 280,
    devToolsOpen: true,
    devToolsDock: 'bottom',
    devToolsHeight: 300,
  });
  assert.deepEqual(dualRoomy, { pageHeight: 314, inspectorHeight: 280, devToolsHeight: 300, overflow: false });

  // 双底栏申请总高超配额但容器仍高于最小和：按余量比例缩放，网页守住 160px
  const dualScaled = computeBottomVerticalBudget({
    stageContainerHeight: 626,
    inspectorOpen: true,
    inspectorDock: 'bottom',
    inspectorHeight: 300,
    devToolsOpen: true,
    devToolsDock: 'bottom',
    devToolsHeight: 300,
  });
  assert.equal(dualScaled.overflow, false);
  assert.equal(dualScaled.pageHeight, 160);
  assert.equal(dualScaled.inspectorHeight + dualScaled.devToolsHeight, 460);
  assert.ok(dualScaled.inspectorHeight >= 180);
  assert.ok(dualScaled.devToolsHeight >= 180);

  // 容器过矮（500px < 160 + 6 + 180 + 180）：报告 overflow=true 且仍守住网页 160px
  const dualOverflow = computeBottomVerticalBudget({
    stageContainerHeight: 500,
    inspectorOpen: true,
    inspectorDock: 'bottom',
    inspectorHeight: 300,
    devToolsOpen: true,
    devToolsDock: 'bottom',
    devToolsHeight: 300,
  });
  assert.equal(dualOverflow.overflow, true);
  assert.equal(dualOverflow.pageHeight, 160);
  assert.equal(dualOverflow.inspectorHeight + dualOverflow.devToolsHeight, 334);
});

test('plugin-brand：内置插件具备独立品牌图标与色相，第三方插件有稳定回退', () => {
  const whistle = getPluginBrand('com.warren.whistle');
  const accounts = getPluginBrand('com.warren.accounts');
  const notes = getPluginBrand('com.example.notes');
  assert.equal(whistle.icon, 'Globe');
  assert.equal(accounts.icon, 'User');
  assert.equal(notes.icon, 'List');
  assert.notEqual(whistle.hue, accounts.hue);
  assert.notEqual(accounts.hue, notes.hue);
  const custom = getPluginBrand('com.thirdparty.custom');
  assert.equal(custom.icon, 'Plug');
  assert.equal(custom.hue, getPluginBrand('com.thirdparty.custom').hue);
});
