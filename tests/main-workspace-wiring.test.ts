import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import {
  applyWorkspaceChangeHint,
  broadcastToTargets,
  buildApplicationMenuTemplate,
  buildSafeModeRelaunchArgs,
  buildSafeModeStatus,
  buildSurfaceLoadUrl,
  createDownloadDeltaEmitter,
  mapPluginShortcutEntries,
  resolveMainFrameBackground,
  resolveNativeScheme,
  resolveReleaseChannel,
  runBootWhistleRecovery,
  safeSend,
  waitForWindowVisible,
} from '../src/main/main-workspace-wiring.ts';

void test('createDownloadDeltaEmitter: 去重、增量派发、移除旧项与 reset', () => {
  const emitted: string[] = [];
  let current: Array<{ downloadId: string; received: number }> | undefined = undefined;
  const emitter = createDownloadDeltaEmitter({
    getDownloads: () => current,
    emitDownloadDelta: (item) => emitted.push(`${item.downloadId}:${item.received}`),
  });
  emitter.emit();
  assert.deepEqual(emitted, []);

  current = [
    { downloadId: 'd1', received: 10 },
    { downloadId: 'd2', received: 20 },
  ];
  emitter.emit();
  emitter.emit();
  assert.deepEqual(emitted, ['d1:10', 'd2:20']);

  current = [{ downloadId: 'd1', received: 30 }];
  emitter.emit();
  assert.deepEqual(emitted, ['d1:10', 'd2:20', 'd1:30']);

  emitter.reset();
  emitter.emit();
  assert.deepEqual(emitted, ['d1:10', 'd2:20', 'd1:30', 'd1:30']);
});

void test('applyWorkspaceChangeHint: 全 7 类提示精确路由且空 stream 安全跳过', () => {
  const calls: string[] = [];
  const invalidations: string[] = [];
  const target = {
    markEnvChanged: (id: string) => calls.push(`env:${id}`),
    markEnvRemoved: (id: string) => calls.push(`envRemoved:${id}`),
    markGroupChanged: (id: string) => calls.push(`group:${id}`),
    markGroupRemoved: (id: string) => calls.push(`groupRemoved:${id}`),
    markSelectionChanged: () => calls.push('selection'),
    markAllDirty: () => calls.push('all'),
  };
  const broadcast = (ev: { scope: string; envId?: string }) => invalidations.push(`${ev.scope}:${ev.envId ?? ''}`);

  applyWorkspaceChangeHint(undefined, { kind: 'all' }, broadcast);
  assert.deepEqual(calls, []);

  applyWorkspaceChangeHint(target, { kind: 'env', envId: 'e1' }, broadcast);
  applyWorkspaceChangeHint(target, { kind: 'envRemoved', envId: 'e1' }, broadcast);
  applyWorkspaceChangeHint(target, { kind: 'group', groupId: 'g1' }, broadcast);
  applyWorkspaceChangeHint(target, { kind: 'groupRemoved', groupId: 'g1' }, broadcast);
  applyWorkspaceChangeHint(target, { kind: 'selection' }, broadcast);
  applyWorkspaceChangeHint(target, { kind: 'domainPrefs', envId: 'e2' }, broadcast);
  applyWorkspaceChangeHint(target, { kind: 'domainPrefs' }, broadcast);
  applyWorkspaceChangeHint(target, { kind: 'all' }, broadcast);

  assert.deepEqual(calls, ['env:e1', 'envRemoved:e1', 'group:g1', 'groupRemoved:g1', 'selection', 'all']);
  assert.deepEqual(invalidations, ['domainPrefs:e2', 'domainPrefs:']);
});

void test('主题、背景、安全模式参数、发布渠道与 surface URL 辅助函数', () => {
  assert.equal(resolveNativeScheme('light', true), 'light');
  assert.equal(resolveNativeScheme('dark', false), 'dark');
  assert.equal(resolveNativeScheme('system', true), 'dark');
  assert.equal(resolveNativeScheme('system', false), 'light');
  assert.match(resolveMainFrameBackground({ theme: 'dark' } as never, false), /^#/);
  assert.match(resolveMainFrameBackground({ theme: 'light' } as never, true), /^#/);

  assert.deepEqual(
    buildSafeModeStatus({
      active: true,
      reason: 'boot-crash-loop',
      consecutiveUnreadyBoots: 2,
      detail: 'crash loop',
    }),
    { active: true, reason: 'boot-crash-loop', consecutiveUnreadyBoots: 2, detail: 'crash loop' },
  );
  assert.deepEqual(buildSafeModeStatus({ active: false, consecutiveUnreadyBoots: 0 }), {
    active: false,
    consecutiveUnreadyBoots: 0,
  });

  assert.deepEqual(buildSafeModeRelaunchArgs(['electron', '--safe-mode', '--foo'], true), ['--foo', '--safe-mode']);
  assert.deepEqual(buildSafeModeRelaunchArgs(['electron', '--safe-mode', '--foo'], false), ['--foo']);
  assert.equal(resolveReleaseChannel('0.3.5-preview.1', undefined), 'preview');
  assert.equal(resolveReleaseChannel('0.3.5', 'preview'), 'preview');
  assert.equal(resolveReleaseChannel('0.3.5', 'stable'), 'stable');

  assert.equal(
    buildSurfaceLoadUrl('overlay', 'http://localhost:5173/', (s) => `warren-app://shell/${s}`).devUrl,
    'http://localhost:5173/?surface=overlay',
  );
  assert.equal(
    buildSurfaceLoadUrl('tooltip', undefined, (s) => `warren-app://shell/${s}`).devUrl,
    'warren-app://shell/tooltip',
  );
});

void test('菜单模板、插件快捷键映射、广播与 waitForWindowVisible', async () => {
  const mapped = mapPluginShortcutEntries([
    { id: 'p1', enabled: true, contributes: { surfaces: [{ id: 's1' }] } } as never,
  ]);
  assert.equal(mapped.length, 1);
  assert.equal(mapped[0]?.id, 'p1');

  const browserHits: string[] = [];
  const pluginHits: string[] = [];
  const menu = buildApplicationMenuTemplate({
    appName: 'Warren',
    pluginBindings: [
      {
        pluginId: 'p1',
        surfaceId: 's1',
        kind: 'popover',
        command: 'open',
        title: 'Open P1',
        accelerator: 'CmdOrCtrl+Shift+P',
      },
    ],
    onBrowserShortcut: (s) => browserHits.push(s),
    onPluginShortcut: (p) => pluginHits.push(`${p.pluginId}:${p.surfaceId}:${p.command ?? ''}`),
  });
  const browserMenu = menu.find((item) => item.label === '浏览器');
  const submenu = browserMenu?.submenu as Array<{ label?: string; click?: () => void }>;
  submenu[0]?.click?.();
  submenu[submenu.length - 1]?.click?.();
  assert.equal(browserHits.length, 1);
  assert.deepEqual(pluginHits, ['p1:s1:open']);

  const menuNoPlugins = buildApplicationMenuTemplate({
    appName: 'Warren',
    pluginBindings: [],
    onBrowserShortcut: () => {},
    onPluginShortcut: () => {},
  });
  assert.equal(menuNoPlugins.length, 5);

  const sent: string[] = [];
  const alive = {
    isDestroyed: () => false,
    send: (ch: string, p?: unknown) => sent.push(`${ch}:${typeof p === 'string' || typeof p === 'number' ? p : ''}`),
  };
  const dead = { isDestroyed: () => true, send: () => sent.push('DEAD') };
  safeSend(undefined, 'a');
  safeSend(dead, 'a');
  safeSend(alive, 'ping');
  broadcastToTargets(
    {
      main: alive,
      overlay: dead,
      tooltip: alive,
      popoverBroadcast: (ch, p) => sent.push(`pop:${ch}:${typeof p === 'string' || typeof p === 'number' ? p : ''}`),
    },
    'ev',
    42,
  );
  broadcastToTargets(
    {
      main: alive,
      popoverBroadcast: (ch) => sent.push(`pop:${ch}`),
    },
    'bare',
  );
  assert.deepEqual(sent, ['ping:', 'ev:42', 'ev:42', 'pop:ev:42', 'bare:', 'pop:bare']);

  // waitForWindowVisible: missing / visible / show event / abort / timeout
  assert.equal(await waitForWindowVisible(() => undefined, 50), false);
  assert.equal(
    await waitForWindowVisible(
      () => ({ isDestroyed: () => false, isVisible: () => true, isMinimized: () => false, on() {}, off() {} }),
      50,
    ),
    true,
  );
  const emitter = new EventEmitter();
  let visible = false;
  const fakeWin = {
    isDestroyed: () => false,
    isVisible: () => visible,
    isMinimized: () => false,
    on: (ev: 'show' | 'restore', fn: () => void) => emitter.on(ev, fn),
    off: (ev: 'show' | 'restore', fn: () => void) => emitter.off(ev, fn),
  };
  const showPromise = waitForWindowVisible(() => fakeWin, 200);
  setTimeout(() => {
    visible = true;
    emitter.emit('show');
  }, 15);
  assert.equal(await showPromise, true);

  visible = false;
  const ac = new AbortController();
  const abortPromise = waitForWindowVisible(() => fakeWin, 200, ac.signal);
  ac.abort();
  assert.equal(await abortPromise, false);
  assert.equal(await waitForWindowVisible(() => fakeWin, 15), false);

  const recovered = await runBootWhistleRecovery({
    whistlePluginId: 'com.warren.whistle',
    safeMode: true,
    listEnvironments: () => [{ id: 'e1', proxyOwnerPlugin: 'com.warren.whistle' }],
    listPlugins: async () => [{ id: 'com.warren.whistle', enabled: false, status: 'disabled' }],
    revertManagedConfigs: async (_pid, ids) => [...(ids ?? [])],
    recordRecovered: () => {},
    recover: async (input) => {
      const st = await input.getPluginState();
      assert.equal(st.installed, true);
      assert.equal(st.enabled, false);
      return input.revertManagedConfigs('com.warren.whistle', ['e1']);
    },
  });
  assert.deepEqual(recovered, ['e1']);
});
