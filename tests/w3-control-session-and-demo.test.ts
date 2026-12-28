import { registerHooks } from 'node:module';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, rm, stat } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { BrowserController } from '../src/main/browser/controller.ts';
import { createEnvironmentConfig, toEnvironment } from '../src/main/domain/environment.ts';
import {
  DEMO_URL,
  ONBOARDING_DEMO_ENV_ID,
  ONBOARDING_DEMO_ENV_NAME,
  buildSampleCommands,
  collectAgentConnectionDiagnostics,
  demoPage,
  demoUrl,
} from '../src/main/demo-page.ts';
import { LONG_INACTIVE_MS, LeaseCoordinator } from '../src/main/env/lease-coordinator.ts';
import { EnvLifecycle } from '../src/main/env/lifecycle.ts';
import { dispatchRpc } from '../src/main/rpc/registry.ts';
import type { DispatchDeps } from '../src/main/rpc/types.ts';
import { validateCliInvocation } from '../bin/commands.mjs';
import { createRpcClient } from '../bin/rpc-client.mjs';
import type { EnvironmentConfig, SpaceId, TabState } from '../src/shared/types.ts';
import { Store } from '../src/main/store.ts';
import type { Tab, TabManager } from '../src/main/tabs.ts';

function createF18Harness(
  options: {
    controlPolicy?: 'ask' | 'auto';
    longInactiveMs?: number;
    leaseTtlMs?: number;
    useRealClock?: boolean;
  } = {},
) {
  let now = 1_000_000;
  let inFlight = false;
  let activeSpace: SpaceId = 'agent';
  let changes = 0;
  const recordedEvents: Array<{ type: string; message: string; actor: string }> = [];
  const configs = new Map<string, EnvironmentConfig>([
    ['alpha', createEnvironmentConfig({ id: 'alpha', storagePath: '/tmp/alpha', createdBy: 'human' })],
  ]);
  const shield = {
    attached: false,
    visible: false,
    label: undefined as string | undefined,
    setCallerLabel(label?: string) {
      this.label = label;
    },
    setVisible(v: boolean) {
      this.visible = v;
    },
    setBounds() {},
    destroy() {
      this.attached = false;
    },
    setMode() {},
    setTheme() {},
    setDockAnchor() {},
    setShowControlPill() {},
    setSession() {},
  };

  let policy: 'ask' | 'auto' = options.controlPolicy ?? 'ask';
  let coordinator!: LeaseCoordinator;
  coordinator = new LeaseCoordinator({
    getEnvironment: (id) => {
      const cfg = configs.get(id);
      if (!cfg) return undefined;
      const lease = coordinator.liveLease(id);
      return {
        ...toEnvironment(cfg),
        ...(lease ? { owner: lease.owner, leaseId: lease.leaseId, leaseExpiresAt: lease.expiresAt } : {}),
      };
    },
    getConfig: (id) => configs.get(id),
    getControlPolicy: () => policy,
    getSpaceManager: () => undefined,
    getSelectedId: () => 'alpha',
    getActiveSpace: () => activeSpace,
    getViewVisible: () => true,
    getPageBounds: () => ({ x: 0, y: 0, width: 1200, height: 800 }),
    getViewportSize: () => ({ width: 1200, height: 800 }),
    selectSpaceView: (_id, space) => {
      activeSpace = space;
    },
    restoreDisplayedFocus: () => {},
    touch: () => {},
    recordEvent: (type, message, actor) => {
      recordedEvents.push({ type, message, actor });
    },
    onChange: () => {
      changes += 1;
    },
    emitBusEvent: () => {},
    createShield: () => shield,
    attachAndRaiseShield: (s) => {
      (s as { attached: boolean }).attached = true;
    },
    detachShield: (s) => {
      (s as { attached: boolean }).attached = false;
    },
    hasInFlightCommand: () => inFlight,
    longInactiveMs: options.longInactiveMs,
    leaseTtlMs: () => options.leaseTtlMs ?? 60_000,
    ...(options.useRealClock ? {} : { now: () => now }),
  });

  return {
    coordinator,
    shield,
    recordedEvents,
    setPolicy(next: 'ask' | 'auto') {
      policy = next;
    },
    setInFlight(value: boolean) {
      inFlight = value;
    },
    setActiveSpace(space: SpaceId) {
      activeSpace = space;
    },
    getActiveSpace() {
      return activeSpace;
    },
    getChanges() {
      return changes;
    },
    advanceMs(ms: number) {
      now += ms;
    },
    now() {
      return now;
    },
  };
}

test('F18 ControlSummary：覆盖全部控制态跃迁、>=5min 不强拆会话与代际防迟到误关', async () => {
  const h = createF18Harness();

  // 0. 初始空闲
  assert.equal(h.coordinator.controlSummary('alpha').state, 'idle');
  assert.equal(h.coordinator.controlSummary('alpha').writeOwner, 'none');

  // awaiting-approval
  h.coordinator.setAwaitingApproval('alpha', { label: 'Codex', action: 'click("#submit")' });
  const awaiting = h.coordinator.controlSummary('alpha');
  assert.equal(awaiting.state, 'awaiting-approval');
  assert.equal(awaiting.canAgentRecover, 'needs-approval');
  assert.equal(awaiting.callerLabel, 'Codex');
  h.coordinator.setAwaitingApproval('alpha', null);

  // 1. 显式 acquire 无在途动作 -> locked-standby（绝不伪造 acting）
  const lease1 = h.coordinator.acquire('alpha', 'agent', 'Claude', 'agent');
  assert.ok(lease1.sessionId, 'acquire 必须返回 sessionId');
  const standby = h.coordinator.controlSummary('alpha');
  assert.equal(standby.state, 'locked-standby');
  assert.equal(standby.writeOwner, 'agent');
  assert.equal(standby.sessionId, lease1.sessionId);
  assert.equal(standby.currentOrLastAction, undefined);

  // 2. 有在途命令且持写锁 -> acting
  h.setInFlight(true);
  h.coordinator.recordAgentActivity('alpha', 'fill("#email")');
  const acting = h.coordinator.controlSummary('alpha');
  assert.equal(acting.state, 'acting');
  assert.equal(acting.currentOrLastAction, 'fill("#email")');

  // 3. 单命令结束 keepSession=true -> waiting-next-step（写锁已空，会话仍活跃）
  h.setInFlight(false);
  h.advanceMs(2_000);
  const rel1 = h.coordinator.release('alpha', lease1.leaseId, 'agent', {
    keepSession: true,
    sessionId: lease1.sessionId,
  });
  assert.equal(rel1.released, true);
  const waiting = h.coordinator.controlSummary('alpha');
  assert.equal(waiting.state, 'waiting-next-step');
  assert.equal(waiting.writeOwner, 'none');
  assert.equal(waiting.sessionId, lease1.sessionId);
  assert.equal(waiting.isLongInactive, false);
  assert.equal(h.shield.attached, true);

  // 4. 推进到 >= 5 分钟 -> inactive-warning，绝不擅自强拆会话！
  h.advanceMs(LONG_INACTIVE_MS - 1);
  assert.equal(h.coordinator.controlSummary('alpha').state, 'waiting-next-step');
  h.advanceMs(1);
  const warned = h.coordinator.controlSummary('alpha');
  assert.equal(warned.state, 'inactive-warning');
  assert.equal(warned.isLongInactive, true);
  assert.ok((warned.inactiveMs ?? 0) >= LONG_INACTIVE_MS);
  assert.equal(h.coordinator.agentSession('alpha')?.active, true, '绝不可强拆长任务会话');
  assert.equal(h.shield.attached, true);
  assert.equal(h.coordinator.checkInactiveTransitions(), true);
  assert.equal(h.coordinator.checkInactiveTransitions(), false, '同代阈值只提醒一次');

  // 5. 人类仅结束托管（不切空间）-> idle + lastEndedSummary.reason='human-ended' + 卸除护盾
  h.setActiveSpace('person');
  const finHuman = h.coordinator.finishAgentSession('alpha', 'human');
  assert.equal(finHuman.finished, true);
  assert.equal(h.getActiveSpace(), 'person');
  assert.equal(h.shield.attached, false);
  assert.equal(h.coordinator.hasLiveLease('alpha'), false);
  const endedByHuman = h.coordinator.controlSummary('alpha');
  assert.equal(endedByHuman.state, 'idle');
  assert.equal(endedByHuman.lastEndedSummary?.reason, 'human-ended');
  assert.equal(endedByHuman.lastEndedSummary?.lastAction, 'fill("#email")');

  // 6. 新会话开启后，旧会话迟到的 finish / release 绝不误杀新会话！
  const lease2 = h.coordinator.acquire('alpha', 'agent', 'NewAgent', 'agent');
  assert.notEqual(lease2.sessionId, lease1.sessionId);
  const staleFinish = h.coordinator.finishAgentSession('alpha', 'agent', { sessionId: lease1.sessionId });
  assert.deepEqual(staleFinish, { finished: false, ignoredReason: 'session-superseded' });
  const staleRelease = h.coordinator.release('alpha', lease2.leaseId, 'agent', {
    keepSession: false,
    sessionId: lease1.sessionId,
  });
  assert.deepEqual(staleRelease, { released: false, ignoredReason: 'session-superseded' });
  assert.equal(h.coordinator.agentSession('alpha')?.sessionId, lease2.sessionId);
  assert.equal(h.coordinator.liveLease('alpha')?.leaseId, lease2.leaseId);

  // 7. 裸 env.finish 遇另一活跃写锁 -> active-lease-conflict（RPC 报 ENV_BUSY）
  const bareFinish = h.coordinator.finishAgentSession('alpha', 'agent');
  assert.deepEqual(bareFinish, { finished: false, ignoredReason: 'active-lease-conflict' });
  const rpcDeps = {
    manager: {
      isDormant: () => false,
      finishAgentSession: (id: string, actor: 'agent' | 'human', opts?: { sessionId?: string; leaseId?: string }) =>
        h.coordinator.finishAgentSession(id, actor, opts),
      release: (
        id: string,
        lid: string,
        actor: 'agent' | 'human',
        opts?: { keepSession?: boolean; sessionId?: string },
      ) => h.coordinator.release(id, lid, actor, opts),
    },
    store: {},
    plugins: {},
    isPackaged: false,
    quit: () => {},
  } as unknown as DispatchDeps;
  await assert.rejects(() => dispatchRpc(rpcDeps, 'env.finish', { id: 'alpha' }), { code: 'ENV_BUSY' });
  assert.deepEqual(await dispatchRpc(rpcDeps, 'env.finish', { id: 'alpha', sessionId: lease1.sessionId }), {
    ok: false,
    finished: false,
    ignoredReason: 'session-superseded',
  });
  assert.deepEqual(
    await dispatchRpc(rpcDeps, 'env.release', { id: 'alpha', leaseId: lease2.leaseId, sessionId: lease1.sessionId }),
    {
      ok: false,
      ignoredReason: 'session-superseded',
    },
  );

  // 8. 人工 takeover 立即作废旧写锁与旧 sessionId，并记录 human-takeover
  const humanTakeoverLease = h.coordinator.takeover('alpha', 'human', 'agent');
  const taken = h.coordinator.controlSummary('alpha');
  assert.equal(taken.state, 'human-takeover');
  assert.equal(taken.canAgentRecover, 'blocked-by-takeover');
  assert.equal(taken.lastEndedSummary?.reason, 'human-takeover');
  assert.equal(h.shield.attached, false);
  assert.throws(() => h.coordinator.assertWritable('alpha', lease2.leaseId, 'agent'), { code: 'CONTROL_REVOKED' });
  assert.deepEqual(h.coordinator.finishAgentSession('alpha', 'agent', { sessionId: lease2.sessionId }), {
    finished: false,
    ignoredReason: 'session-superseded',
  });
  assert.deepEqual(
    h.coordinator.release('alpha', lease2.leaseId, 'agent', { keepSession: false, sessionId: lease2.sessionId }),
    { released: false, ignoredReason: 'session-superseded' },
  );

  // 8b. 人工 takeover 跨过 60s TTL 后：ask 策略仍持久阻断 Agent 抢锁，人类仍可解除接管
  h.advanceMs(60_001);
  assert.equal(h.coordinator.pruneExpiredLeases(), 1);
  assert.equal(h.coordinator.isHumanTakeover('alpha'), true);
  assert.equal(h.coordinator.spaceOwner('alpha', 'agent'), 'human');
  assert.equal(h.coordinator.controlSummary('alpha').state, 'human-takeover');
  assert.equal(h.coordinator.controlSummary('alpha').canAgentRecover, 'blocked-by-takeover');
  assert.throws(
    () => h.coordinator.acquire('alpha', 'agent', 'SneakyAgent', 'agent'),
    (err: Error & { code?: string; reason?: string }) => err.code === 'ENV_BUSY' && err.reason === 'user_takeover',
  );
  // 过期后人类调用 release 依然能成功解除接管（不把人类困死在 takeover 状态）
  assert.deepEqual(h.coordinator.release('alpha', humanTakeoverLease.leaseId, 'human'), { released: true });
  assert.equal(h.coordinator.isHumanTakeover('alpha'), false);
  assert.equal(h.coordinator.controlSummary('alpha').state, 'idle');

  // 8c. auto 策略下即使 60s TTL 过期，Agent 也可合法自动接管并记录 control.autoTakeover
  h.coordinator.takeover('alpha', 'human', 'agent');
  h.advanceMs(60_001);
  h.coordinator.pruneExpiredLeases();
  h.setPolicy('auto');
  assert.equal(h.coordinator.controlSummary('alpha').canAgentRecover, 'auto');
  const autoAfterExpiry = h.coordinator.acquire('alpha', 'agent', 'AutoBot', 'agent');
  assert.equal(autoAfterExpiry.owner, 'agent');
  assert.equal(h.coordinator.isHumanTakeover('alpha'), false);
  assert.ok(h.recordedEvents.some((e) => e.type === 'control.autoTakeover'));
  h.setPolicy('ask');
  h.coordinator.finishAgentSession('alpha', 'human');

  // 9. CLI 白名单与 rpc-client 自动租约携带 sessionId
  assert.equal(validateCliInvocation(['env', 'finish', 'alpha', '--session=sess-1']).ok, true);
  assert.equal(validateCliInvocation(['env', 'finish', 'alpha', '--lease=lease-1']).ok, true);
  const recorded: Array<{ method: string; params: Record<string, unknown> }> = [];
  const runtimeFile = path.join(await mkdtemp(path.join(tmpdir(), 'warren-w3-rpc-')), 'runtime.json');
  const server = net.createServer((socket) => {
    let buf = '';
    socket.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const idx = buf.indexOf('\n');
      if (idx < 0) return;
      const req = JSON.parse(buf.slice(0, idx));
      recorded.push({ method: req.method, params: req.params });
      const result =
        req.method === 'env.acquire'
          ? { leaseId: 'lease-auto', sessionId: 'sess-auto', expiresAt: Date.now() + 60_000 }
          : { ok: true };
      socket.end(JSON.stringify({ id: req.id, ok: true, result }) + '\n');
    });
  });
  const sockPath = path.join(path.dirname(runtimeFile), 'envd.sock');
  try {
    await new Promise<void>((resolve) => server.listen(sockPath, resolve));
    const { writeFile } = await import('node:fs/promises');
    await writeFile(runtimeFile, JSON.stringify({ socketPath: sockPath, token: 't1' }), 'utf8');
    const client = createRpcClient({ runtimeFile });
    await client.withLease('alpha', {}, 'test', async () => 'done');
    assert.equal(recorded[0]?.method, 'env.acquire');
    assert.equal(recorded[1]?.method, 'env.release');
    assert.equal(recorded[1]?.params.keepSession, true);
    assert.equal(recorded[1]?.params.sessionId, 'sess-auto');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(path.dirname(runtimeFile), { recursive: true, force: true });
  }
});

test('F10 demo-page：纯离线零外网 HTML、CSP 严格、表单结构确定与连接诊断返回真实探测结果', async () => {
  const personUrl = demoUrl(ONBOARDING_DEMO_ENV_ID, 'person');
  const agentUrl = demoUrl(ONBOARDING_DEMO_ENV_ID, 'agent');
  assert.ok(personUrl.startsWith(`${DEMO_URL}/?role=person`));
  assert.ok(agentUrl.startsWith(`${DEMO_URL}/?role=agent`));

  const personHtml = demoPage({
    role: 'person',
    environment: { id: ONBOARDING_DEMO_ENV_ID, name: '协作示例 <script>' },
  });
  assert.match(
    personHtml,
    /<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; form-action 'self' warren:\/\/demo;" \/>/,
    'person 页必须声明严格离线 CSP',
  );
  assert.doesNotMatch(personHtml, /script-src/i, 'CSP 不得放开 script-src');
  assert.match(personHtml, /id="person-note"/);
  assert.match(personHtml, /&lt;script&gt;/, '必须转义环境名防注入');
  assert.doesNotMatch(personHtml, /<script/i, '零脚本执行');
  assert.doesNotMatch(personHtml, /https?:\/\//i, '零外网资源');

  const agentPending = demoPage({ role: 'agent', environment: { id: ONBOARDING_DEMO_ENV_ID, name: '协作示例' } });
  assert.match(
    agentPending,
    /<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; form-action 'self' warren:\/\/demo;" \/>/,
    'agent 页必须声明严格离线 CSP',
  );
  assert.doesNotMatch(agentPending, /script-src/i, 'CSP 不得放开 script-src');
  assert.match(agentPending, /id="demo-task-note"/);
  assert.match(agentPending, /id="demo-step-check"/);
  assert.match(agentPending, /id="demo-mark-done"/);
  assert.match(agentPending, /data-status="pending"/);
  assert.doesNotMatch(agentPending, /<script/i);
  assert.doesNotMatch(agentPending, /https?:\/\//i);

  const agentDone = demoPage({
    role: 'agent',
    environment: { id: ONBOARDING_DEMO_ENV_ID, name: '协作示例' },
    note: '完成整理 <b>ok</b>',
    checked: true,
    done: true,
  });
  assert.match(agentDone, /data-status="done"/);
  assert.match(agentDone, /id="demo-recorded-note"/);
  assert.match(agentDone, /&lt;b&gt;ok&lt;\/b&gt;/);

  const cmds = buildSampleCommands('/app/bin/warren.mjs', 'shop-01');
  assert.ok(cmds.some((cmd) => cmd.includes('shop-01') && cmd.includes('warren://demo?role=agent')));
  assert.ok(cmds.some((cmd) => cmd.includes('env finish shop-01')));

  const dir = await mkdtemp(path.join(tmpdir(), 'warren-w3-diag-'));
  const sockPath = path.join(dir, 'envd.sock');
  const srv = net.createServer();
  try {
    const offline = await collectAgentConnectionDiagnostics({
      cliEntryPath: '/app/bin/warren.mjs',
      socketPath: sockPath,
      appVersion: '0.3.5',
      skillsInstalledCount: 2,
      envId: 'alpha',
    });
    assert.equal(offline.socketListening, false);
    assert.equal(offline.appVersion, '0.3.5');
    assert.equal(offline.skillsInstalledCount, 2);

    await new Promise<void>((resolve) => srv.listen(sockPath, resolve));
    const online = await collectAgentConnectionDiagnostics({
      cliEntryPath: '/app/bin/warren.mjs',
      socketPath: sockPath,
      appVersion: '0.3.5',
      skillsInstalledCount: 2,
      envId: 'alpha',
    });
    assert.equal(online.socketListening, true);
  } finally {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});

test('#55 lifecycle 3 个微边界回归：#pendingStarts 排空、headed:false 恢复挂窗、confirmToken 跨标签换脏无碰撞', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'warren-w3-lc-'));
  try {
    const store = new Store(dir);
    await store.load();
    store.create({ id: 'slow', name: '慢启动' });
    store.create({ id: 'headless-sel', name: '无头选中', headed: false });
    store.create({ id: 'tok-env', name: '令牌测试' });

    const events: string[] = [];
    let releasePrepare!: () => void;
    let prepareStarted!: () => void;
    const prepareStartedPromise = new Promise<void>((resolve) => {
      prepareStarted = resolve;
    });
    const prepareGate = new Promise<void>((resolve) => {
      releasePrepare = resolve;
    });
    let selectedId: string | undefined;
    const selectEnvCalls: string[] = [];

    const tabsByEnvSpace = new Map<string, { tabs: TabState[]; editSeqs: Map<string, number> }>();
    const makeManager = (envId: string, space: SpaceId): TabManager => {
      const key = `${envId}:${space}`;
      const state = { tabs: [] as TabState[], editSeqs: new Map<string, number>() };
      tabsByEnvSpace.set(key, state);
      return {
        get size() {
          return state.tabs.length;
        },
        get activeId() {
          return state.tabs[0]?.id;
        },
        list: () => state.tabs.map((t) => ({ ...t })),
        create: (opts: { url?: string; activate?: boolean }) => {
          const tabState: TabState = {
            id: `tab-${state.tabs.length + 1}`,
            space,
            title: '',
            url: opts.url ?? 'warren://newtab',
            loading: false,
            audible: false,
            muted: false,
            editDirtiness: 'clean',
            createdAt: new Date().toISOString(),
          };
          state.tabs.push(tabState);
          return { id: tabState.id, state: tabState, webContents: undefined } as unknown as Tab;
        },
        editSeqOf: (tabId: string) => state.editSeqs.get(tabId) ?? 0,
        detach: () => {},
        destroy: () => {
          state.tabs.length = 0;
        },
      } as unknown as TabManager;
    };

    const lifecycle = new EnvLifecycle({
      store,
      prepareSession: async (id, config) => {
        if (id === 'slow') {
          events.push('prepare:start');
          prepareStarted();
          await prepareGate;
          events.push('prepare:end');
          // 确认 remove() 未在 prepareSession 结束前先删目录
          await stat(config.storagePath);
        }
        return { session: {} as Electron.Session, trustedCa: undefined };
      },
      prepareWakeSession: () => ({ session: {} as Electron.Session, trustedCa: undefined }),
      clearStorageData: async () => {},
      dropNet: () => {
        events.push('dropNet');
      },
      ensureDirectory: async (d) => {
        await mkdir(d, { recursive: true });
      },
      removeDirectory: async (d) => {
        events.push('removeDir');
        await rm(d, { recursive: true, force: true });
      },
      wireDownloads: () => {},
      attachSessionTelemetry: () => {},
      detachNet: () => {},
      detachTelemetry: () => {},
      isNetBusy: () => false,
      createSpaceManager: (id, space) => makeManager(id, space),
      newTabUrl: (id) => `warren://newtab/?env=${id}`,
      decorate: (env) => env,
      selectEnv: (id) => {
        selectedId = id;
        selectEnvCalls.push(id);
      },
      clearSelectedIf: (id) => {
        if (selectedId === id) selectedId = undefined;
      },
      getSelectedId: () => selectedId,
      hasLiveLease: () => false,
      clearLeaseAndShield: () => {},
      closeEnvDevTools: () => {},
      destroyAllDevTools: () => {},
      onChange: () => {},
      emitBusEvent: () => {},
      waitForInitialLoad: async () => {},
    });

    // ① stop('slow') 紧接 remove('slow')：remove 必须等待在途 prepareSession 完全收敛后再 dropNet / removeDir
    const slowStart = lifecycle.start('slow');
    await prepareStartedPromise;
    lifecycle.stop('slow');
    const removePromise = lifecycle.remove('slow');
    await Promise.resolve();
    assert.ok(!events.includes('dropNet'), 'prepareSession 尚未结束前不得提前 dropNet');
    assert.ok(!events.includes('removeDir'), 'prepareSession 尚未结束前不得提前 removeDir');
    releasePrepare();
    await Promise.allSettled([slowStart, removePromise]);
    assert.ok(events.indexOf('prepare:end') < events.indexOf('dropNet'), 'prepare:end 必须早于 dropNet');
    assert.ok(events.indexOf('prepare:end') < events.indexOf('removeDir'), 'prepare:end 必须早于 removeDir');

    // ② restoreRunning 中 selected 为 headed: false 时，启动成功后必须补调 selectEnv 挂窗
    selectEnvCalls.length = 0;
    const restored = await lifecycle.restoreRunning(['headless-sel'], 'headless-sel');
    assert.deepEqual(restored, ['headless-sel']);
    assert.equal(selectEnvCalls.length, 2, '应在 start 前预置 selected 并在 headed:false 启动完成后补调挂窗');
    assert.deepEqual(selectEnvCalls, ['headless-sel', 'headless-sel']);

    // ③ confirmToken 跨标签一清一脏和值相等时仍必须互异
    await lifecycle.start('tok-env');
    const personState = tabsByEnvSpace.get('tok-env:person')!;
    const tabB: TabState = {
      id: 'tab-2',
      space: 'person',
      title: 'B',
      url: 'https://b.test',
      loading: false,
      audible: false,
      muted: false,
      editDirtiness: 'clean',
      createdAt: new Date().toISOString(),
    };
    personState.tabs.push(tabB);
    personState.tabs[0]!.editDirtiness = 'edited';
    personState.editSeqs.set(personState.tabs[0]!.id, 1);
    const tokenA = lifecycle.confirmTokenOf('tok-env');

    personState.tabs[0]!.editDirtiness = 'clean';
    personState.tabs[1]!.editDirtiness = 'edited';
    personState.editSeqs.set('tab-2', 1);
    const tokenB = lifecycle.confirmTokenOf('tok-env');
    assert.notEqual(tokenA, tokenB, '跨标签一清一脏和值均为 1 时令牌必须互异');
    assert.match(tokenA, /person\/tab-1=1:1$/);
    assert.match(tokenB, /person\/tab-2=1:1$/);

    lifecycle.shutdown();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('F18 独立失活定时器（idleMs=0 解耦）、持续 renew 跨 >5min 不误报警、审批闭环（approve/reject/timeout/takeover）', async () => {
  // 1. 合法长任务持续 renew 跨过 > 5min（LONG_INACTIVE_MS），绝不误报 inactive-warning
  const hRenew = createF18Harness();
  const lease = hRenew.coordinator.acquire('alpha', 'agent', 'LongRunner', 'agent');
  for (let i = 0; i < 12; i += 1) {
    hRenew.advanceMs(45_000); // 12 * 45s = 540s > 5min
    const renewed = hRenew.coordinator.renew('alpha', lease.leaseId);
    assert.equal(renewed.leaseId, lease.leaseId);
    const summary = hRenew.coordinator.controlSummary('alpha');
    assert.notEqual(summary.state, 'inactive-warning');
    assert.equal(summary.isLongInactive, false);
    assert.equal(hRenew.coordinator.checkInactiveTransitions(), false);
  }
  hRenew.coordinator.dispose();

  // 2. 审批闭环：approve / reject / timeout / takeover 取消
  const hAppr = createF18Harness();
  assert.deepEqual(hAppr.coordinator.approveAgentControl('alpha'), { approved: false });
  assert.deepEqual(hAppr.coordinator.rejectAgentControl('alpha'), { rejected: false });

  const approvePromise = hAppr.coordinator.waitForControlApproval('alpha', { label: 'Codex', action: 'click()' }, 5000);
  assert.equal(hAppr.coordinator.controlSummary('alpha').state, 'awaiting-approval');
  assert.deepEqual(hAppr.coordinator.approveAgentControl('alpha'), { approved: true });
  await approvePromise;
  assert.equal(hAppr.coordinator.controlSummary('alpha').state, 'idle');

  const rejectPromise = hAppr.coordinator.waitForControlApproval('alpha', { label: 'Codex', action: 'fill()' }, 5000);
  assert.equal(hAppr.coordinator.controlSummary('alpha').state, 'awaiting-approval');
  assert.deepEqual(hAppr.coordinator.rejectAgentControl('alpha'), { rejected: true });
  await assert.rejects(() => rejectPromise, { code: 'APPROVAL_REJECTED' });
  assert.equal(hAppr.coordinator.controlSummary('alpha').state, 'idle');

  const timeoutPromise = hAppr.coordinator.waitForControlApproval('alpha', { label: 'Codex', action: 'submit()' }, 25);
  await assert.rejects(() => timeoutPromise, { code: 'APPROVAL_TIMEOUT' });
  assert.equal(hAppr.coordinator.controlSummary('alpha').state, 'idle');

  const takeoverCancelPromise = hAppr.coordinator.waitForControlApproval('alpha', { label: 'Codex' }, 5000);
  hAppr.coordinator.takeover('alpha', 'human', 'agent');
  await assert.rejects(() => takeoverCancelPromise, { code: 'APPROVAL_REJECTED' });
  assert.equal(hAppr.coordinator.controlSummary('alpha').state, 'human-takeover');
  hAppr.coordinator.dispose();

  // 3. 独立定时器：无 EnvLifecycle（等价于 idleMs=0, tabSleepMs=0），仍能准时推送 inactive-warning 且 dispose() 零残留
  const hTimer = createF18Harness({ useRealClock: true, longInactiveMs: 60, leaseTtlMs: 30_000 });
  const tLease = hTimer.coordinator.acquire('alpha', 'agent', 'TimerBot', 'agent');
  hTimer.coordinator.release('alpha', tLease.leaseId, 'agent', {
    keepSession: true,
    sessionId: tLease.sessionId,
  });
  const changesBeforeWarn = hTimer.getChanges();
  await new Promise<void>((resolve) => setTimeout(resolve, 140));
  assert.equal(hTimer.coordinator.controlSummary('alpha').state, 'inactive-warning');
  assert.ok(hTimer.getChanges() > changesBeforeWarn, '独立定时器必须自动触发 onChange 推送失活提醒');
  const changesAfterDispose = hTimer.getChanges();
  hTimer.coordinator.dispose();
  await new Promise<void>((resolve) => setTimeout(resolve, 80));
  assert.equal(hTimer.getChanges(), changesAfterDispose, 'dispose() 后不得再触发任何定时器回调');
});

test('F10 危险导航协议拦截：BrowserController.navigate 直接拦截非法 scheme 且零 CDP 发送', async () => {
  const cdpCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const fakeWc = Object.assign(new EventEmitter(), {
    id: 101,
    isDestroyed: () => false,
    isLoading: () => false,
    getURL: () => 'https://safe.example.test/',
    getTitle: () => 'Safe',
    navigationHistory: {
      canGoBack: () => false,
      canGoForward: () => false,
      goBack: () => {},
      goForward: () => {},
    },
    debugger: {
      isAttached: () => true,
      attach: () => {},
      detach: () => {},
      on: () => {},
      off: () => {},
      sendCommand: async (method: string, params: Record<string, unknown>) => {
        cdpCalls.push({ method, params });
        return {};
      },
    },
  });
  const controller = new BrowserController(fakeWc as unknown as Electron.WebContents, {
    envId: 'alpha',
    tabId: 'tab-1',
    tabIndex: () => 0,
    pending: {
      dialogOpen: () => null,
      consume: () => [],
      setDialog: () => {},
      clearDialog: () => {},
      setAutoDialog: () => {},
      getAutoDialog: () => 'none',
    } as never,
    lastNavigationError: () => null,
  });

  for (const blocked of [
    'file:///etc/passwd',
    'javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'vbscript:msgbox(1)',
    'chrome://settings',
    'warren://other',
  ]) {
    await assert.rejects(() => controller.navigate(blocked), { code: 'BAD_REQUEST' });
  }
  assert.equal(cdpCalls.length, 0, '非法协议拦截必须在调用 Page.navigate 之前生效');
});

test('F10 EnvironmentManager 集成：runOnboardingDemo 成功闭环、CAPACITY_BLOCKED 回滚零孤儿、cleanup 拒绝非演示环境与 takeover 过期 owner', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'warren-w3-mgr-'));
  const electronUrl =
    'data:text/javascript,' +
    encodeURIComponent(`
    import { EventEmitter } from 'node:events';
    export class BrowserWindow extends EventEmitter {
      constructor() {
        super();
        const children = [];
        this.contentView = {
          children,
          addChildView(v, idx) {
            const cur = children.indexOf(v);
            if (cur >= 0) children.splice(cur, 1);
            if (typeof idx === 'number') children.splice(idx, 0, v);
            else children.push(v);
          },
          removeChildView(v) {
            const cur = children.indexOf(v);
            if (cur >= 0) children.splice(cur, 1);
          },
        };
        this.webContents = Object.assign(new EventEmitter(), {
          isDestroyed: () => false,
          send() {},
          focus() {},
          executeJavaScript: async () => null,
        });
      }
      isDestroyed() { return false; }
      isMinimized() { return false; }
      isVisible() { return true; }
      isFocused() { return true; }
      isFullScreen() { return false; }
      isMaximized() { return false; }
      getBounds() { return { x: 0, y: 0, width: 1280, height: 800 }; }
      getContentSize() { return [1280, 800]; }
      show() {}
      showInactive() {}
      hide() {}
      focus() {}
    }
    export class WebContentsView {
      constructor(opts = {}) {
        const wc = opts.webContents ?? Object.assign(new EventEmitter(), {
          id: Math.floor(Math.random() * 100000) + 1,
          _url: '',
          _title: '',
          isDestroyed: () => false,
          isLoading: () => false,
          isCurrentlyAudible: () => false,
          isAudioMuted: () => false,
          isDevToolsOpened: () => false,
          getURL() { return this._url; },
          getTitle() { return this._title; },
          setWindowOpenHandler() {},
          setAudioMuted() {},
          setBackgroundThrottling() {},
          getOSProcessId: () => 12345,
          focus() {},
          reload() {},
          reloadIgnoringCache() {},
          executeJavaScript: async () => null,
          invalidate() {},
          close() { this.emit('destroyed'); },
          loadURL: async function (url) {
            this._url = url;
            this.emit('did-navigate', {}, url);
            this.emit('did-stop-loading');
          },
          navigationHistory: {
            canGoBack: () => false,
            canGoForward: () => false,
            goBack() {},
            goForward() {},
          },
          debugger: Object.assign(new EventEmitter(), {
            isAttached: () => true,
            attach() {},
            detach() {},
            sendCommand: async (method, params = {}) => {
              if (method === 'Page.navigate' && params.url) {
                wc._url = params.url;
                return { frameId: 'f1' };
              }
              if (method === 'Runtime.evaluate') {
                return { result: { type: 'string', value: 'complete' } };
              }
              return {};
            },
          }),
        });
        this.webContents = wc;
      }
      setBounds() {}
      setVisible() {}
      setBackgroundColor() {}
    }
    const fakeSession = () => ({
      getUserAgent: () => 'Mozilla/5.0 Electron/45',
      setUserAgent() {},
      setPermissionRequestHandler() {},
      setProxy: async () => {},
      setCertificateVerifyProc() {},
      clearStorageData: async () => {},
      clearCache: async () => {},
      extensions: { getAllExtensions: () => [], loadExtension: async () => {} },
      protocol: { handle() {}, unhandle() {} },
      webRequest: {
        onBeforeRequest() {},
        onBeforeSendHeaders() {},
        onHeadersReceived() {},
        onCompleted() {},
        onErrorOccurred() {},
      },
      on() {},
      removeListener() {},
      cookies: { get: async () => [], set: async () => {}, remove: async () => {} },
    });
    export const session = {
      fromPath: () => fakeSession(),
      defaultSession: fakeSession(),
    };
    export const app = {
      getPath: () => '/tmp',
      getVersion: () => '0.3.5',
      isPackaged: false,
    };
    export const ipcMain = { handle() {}, on() {}, removeListener() {} };
    export const dialog = { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) };
    export const nativeTheme = { themeSource: 'dark', shouldUseDarkColors: true };
    export const shell = { openPath: async () => '', showItemInFolder() {} };
    export const Menu = { buildFromTemplate: () => ({ popup() {} }) };
    export const net = { request: () => { throw new Error('offline'); } };
    export const screen = { getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1280, height: 800 } }) };
    export default { BrowserWindow, WebContentsView, session, app, ipcMain, dialog, nativeTheme, shell, Menu, net, screen };
  `);

  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === 'electron') {
        return { url: electronUrl, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
  });

  try {
    const { EnvironmentManager } = await import('../src/main/environments.ts');
    const { EnvViewCoordinator } = await import('../src/main/env/view-coordinator.ts');
    const { Tab } = await import('../src/main/tabs.ts');
    const electronMod = await import('electron');
    const store = new Store(dir);
    await store.load();
    const win = new electronMod.BrowserWindow();
    const mgr = new EnvironmentManager(store, win as unknown as Electron.BrowserWindow, () => {});

    try {
      // 1. 拒绝清理非演示环境
      mgr.create({ id: 'user-prod', name: '生产环境' });
      await assert.rejects(() => mgr.cleanupOnboardingDemo('user-prod'), { code: 'BAD_REQUEST' });
      assert.ok(mgr.get('user-prod'), '非演示环境绝不可被误删');

      // 2. 不存在的演示环境返回 removed: false
      assert.deepEqual(await mgr.cleanupOnboardingDemo(ONBOARDING_DEMO_ENV_ID), {
        removed: false,
        envId: ONBOARDING_DEMO_ENV_ID,
      });

      // 3. runOnboardingDemo 成功闭环（stub controller 动作避免无真实 Chromium 渲染树阻塞，完整跑通创建/启动/租约/演示/释放）
      const origControllerFor = mgr.controllerFor.bind(mgr);
      const demoActions: string[] = [];
      mgr.controllerFor = (id, ref, space) => {
        const ctrl = origControllerFor(id, ref, space);
        return Object.assign(ctrl, {
          navigate: async (url: string) => {
            demoActions.push(`navigate:${url}`);
            return { url };
          },
          fill: async (_t: unknown, val: string) => {
            demoActions.push(`fill:${val}`);
          },
          check: async () => {
            demoActions.push('check');
          },
          click: async () => {
            demoActions.push('click');
          },
        });
      };
      const demoRes = await mgr.runOnboardingDemo();
      assert.equal(demoRes.envId, ONBOARDING_DEMO_ENV_ID);
      assert.equal(mgr.get(ONBOARDING_DEMO_ENV_ID)?.name, ONBOARDING_DEMO_ENV_NAME);
      assert.ok(demoRes.sessionId, '演示后应保留 Agent 托管会话');
      assert.ok(demoActions.some((a) => a.startsWith('navigate:warren://demo/?role=agent')));
      assert.ok(demoActions.includes('check'));
      assert.ok(demoActions.includes('click'));
      mgr.controllerFor = origControllerFor;

      // 4. EnvironmentManager 导航入口拦截非法协议、放行 warren://newtab 与 https
      assert.throws(() => mgr.newTab(ONBOARDING_DEMO_ENV_ID, 'file:///etc/passwd', undefined, 'person'), {
        code: 'BAD_REQUEST',
      });
      assert.throws(
        () => mgr.humanNavigate(ONBOARDING_DEMO_ENV_ID, { kind: 'goto', url: 'javascript:alert(1)' }, 'person'),
        { code: 'BAD_REQUEST' },
      );
      const okTab = mgr.newTab(ONBOARDING_DEMO_ENV_ID, 'warren://newtab/?env=warren-demo', undefined, 'person');
      assert.ok(okTab.id);

      // 4b. TabManager.#wire 的 will-navigate 拦截非法协议并放行合法地址
      const demoTabCtrl = mgr.controllerFor(ONBOARDING_DEMO_ENV_ID, okTab.id, 'person');
      assert.ok(demoTabCtrl);
      const tabWc = (demoTabCtrl as unknown as { page?: { wc?: EventEmitter } }).page?.wc;
      assert.ok(tabWc, '必须获取到 tab WebContents 以验证 will-navigate 拦截');
      let blocked = false;
      tabWc.emit('will-navigate', { preventDefault: () => (blocked = true) }, 'file:///etc/passwd');
      assert.equal(blocked, true, 'will-navigate 必须拦截 file://');
      let allowedBlocked = false;
      tabWc.emit('will-navigate', { preventDefault: () => (allowedBlocked = true) }, 'https://example.com');
      assert.equal(allowedBlocked, false, 'will-navigate 必须放行 https://');

      // 4c. Tab.loadURL 最后一道硬防线：拦截危险协议且零 wc.loadURL 调用，放行合法 view-source:https://
      const loadedUrls: string[] = [];
      const fakeTabWc = Object.assign(new EventEmitter(), {
        isDestroyed: () => false,
        loadURL: async (url: string) => {
          loadedUrls.push(url);
        },
      });
      const guardTab = new Tab('guard-tab', {
        session: electronMod.session.defaultSession as unknown as Electron.Session,
        space: 'person',
        webContents: fakeTabWc as unknown as Electron.WebContents,
      });
      for (const badUrl of ['file:///etc/passwd', 'javascript:alert(1)', 'view-source:file:///etc/passwd']) {
        assert.throws(() => guardTab.loadURL(badUrl), { code: 'BAD_REQUEST' });
      }
      assert.equal(loadedUrls.length, 0, '非法协议绝不得送入 wc.loadURL');
      guardTab.loadURL('view-source:https://example.com');
      assert.deepEqual(loadedUrls, ['view-source:https://example.com']);

      // 4d. EnvViewCoordinator.newTab 直接拦截恶意链接，同时保留 view-source:https://
      const createdTabUrls: string[] = [];
      const mockTabs = {
        create: ({ url }: { url: string }) => {
          createdTabUrls.push(url);
          return { id: 'vc-t1' };
        },
        item: (id: string) => ({
          id,
          space: 'person',
          title: '',
          url: createdTabUrls.at(-1) ?? '',
          loading: false,
          audible: false,
          muted: false,
          documentVersion: 1,
          editDirtiness: 'clean',
          createdAt: '',
          active: true,
        }),
        list: () => [],
      };
      const vc = new EnvViewCoordinator({
        window: win as unknown as Electron.BrowserWindow,
        store,
        sessions: {} as never,
        getLifecycle: () =>
          ({
            activeSpaceOf: () => 'person',
            spaceManager: () => mockTabs,
            spacesFor: () => undefined,
            allSpacesEntries: () => [],
            touch: () => {},
            rememberRunning: () => {},
            rememberTabs: () => {},
            onSpaceEmpty: () => {},
            maxRunning: 8,
            isTabThrottlingEnabled: () => true,
          }) as never,
        getLeases: () =>
          ({
            syncShield: () => {},
            detachShieldOnly: () => {},
            repositionShield: () => {},
            setShieldVisible: () => {},
            isAgentControlling: () => false,
            canHumanNavigate: () => true,
            assertHumanAgentWritable: () => {},
            showVisualAction: () => {},
            touchAgentSession: () => {},
            rawLease: () => undefined,
            shieldAttached: () => false,
          }) as never,
        onChange: () => {},
        emitBusEvent: () => {},
      });
      assert.throws(() => vc.newTab(ONBOARDING_DEMO_ENV_ID, 'file:///etc/passwd', { activate: true }, 'person'), {
        code: 'BAD_REQUEST',
      });
      assert.throws(
        () => vc.newTab(ONBOARDING_DEMO_ENV_ID, 'view-source:file:///etc/passwd', { activate: true }, 'person'),
        { code: 'BAD_REQUEST' },
      );
      assert.equal(createdTabUrls.length, 0);
      vc.newTab(ONBOARDING_DEMO_ENV_ID, 'view-source:https://example.com', { activate: true }, 'person');
      assert.deepEqual(createdTabUrls, ['view-source:https://example.com']);

      // 5. takeover 超过 60s 租约过期后，env.owner 与 spaces[agent].owner 仍为 'human'（不掉回 'none' 造成 UI 撕裂）
      const origNow = Date.now;
      let fakeNow = origNow();
      Date.now = () => fakeNow;
      try {
        mgr.takeover(ONBOARDING_DEMO_ENV_ID, 'human', 'agent');
        assert.equal(mgr.get(ONBOARDING_DEMO_ENV_ID)?.owner, 'human');
        assert.equal(mgr.get(ONBOARDING_DEMO_ENV_ID)?.spaces.find((s) => s.id === 'agent')?.owner, 'human');
        fakeNow += 61_000;
        assert.equal(mgr.get(ONBOARDING_DEMO_ENV_ID)?.owner, 'human', '60s 租约到期后 owner 仍须保持 human');
        assert.equal(
          mgr.get(ONBOARDING_DEMO_ENV_ID)?.spaces.find((s) => s.id === 'agent')?.owner,
          'human',
          '60s 租约到期后 spaces[agent].owner 仍须保持 human',
        );
        assert.equal(mgr.controlSummary(ONBOARDING_DEMO_ENV_ID).state, 'human-takeover');

        // 5b. RPC env.acquire 在人工接管 + standard ask 策略下：
        //     默认不传 waitForApproval 仍同步快速拒绝 ENV_BUSY；
        //     传 waitForApproval: true 真实进入 awaiting-approval，approve 解锁并清除残余 takeover，reject 保留 takeover。
        store.setAppSettings({ accessMode: 'standard', controlPolicy: 'ask' });
        const rpcDeps = {
          manager: mgr,
          store,
          plugins: {},
          isPackaged: false,
          quit: () => {},
        } as unknown as DispatchDeps;
        await assert.rejects(
          () => dispatchRpc(rpcDeps, 'env.acquire', { id: ONBOARDING_DEMO_ENV_ID, label: 'Codex' }),
          (err: Error & { code?: string; reason?: string }) =>
            err.code === 'ENV_BUSY' && err.reason === 'user_takeover',
        );

        const approvedAcquire = dispatchRpc(rpcDeps, 'env.acquire', {
          id: ONBOARDING_DEMO_ENV_ID,
          label: 'Codex',
          waitForApproval: true,
          approvalTimeoutMs: 5000,
        }) as Promise<{ owner: string; leaseId: string }>;
        assert.equal(mgr.controlSummary(ONBOARDING_DEMO_ENV_ID).state, 'awaiting-approval');
        assert.deepEqual(mgr.approveAgentControl(ONBOARDING_DEMO_ENV_ID), { approved: true });
        const acquiredAfterApprove = await approvedAcquire;
        assert.equal(acquiredAfterApprove.owner, 'agent');
        assert.ok(acquiredAfterApprove.leaseId);
        assert.equal(mgr.get(ONBOARDING_DEMO_ENV_ID)?.spaces.find((s) => s.id === 'agent')?.owner, 'agent');

        // 拒绝分支：重新人工接管并过期 60s 后，rejectAgentControl 拒绝并保持 human-takeover
        mgr.takeover(ONBOARDING_DEMO_ENV_ID, 'human', 'agent');
        fakeNow += 61_000;
        const rejectedAcquire = dispatchRpc(rpcDeps, 'env.acquire', {
          id: ONBOARDING_DEMO_ENV_ID,
          label: 'Codex',
          waitForApproval: true,
          approvalTimeoutMs: 5000,
        });
        assert.equal(mgr.controlSummary(ONBOARDING_DEMO_ENV_ID).state, 'awaiting-approval');
        assert.deepEqual(mgr.rejectAgentControl(ONBOARDING_DEMO_ENV_ID), { rejected: true });
        await assert.rejects(() => rejectedAcquire, { code: 'APPROVAL_REJECTED' });
        assert.equal(mgr.controlSummary(ONBOARDING_DEMO_ENV_ID).state, 'human-takeover');
        assert.equal(mgr.get(ONBOARDING_DEMO_ENV_ID)?.spaces.find((s) => s.id === 'agent')?.owner, 'human');

        // 5c. 复用处于人工接管态的 warren-demo 运行 runOnboardingDemo 时，也会进入 awaiting-approval 并可批准继续
        const origCtrl = mgr.controllerFor.bind(mgr);
        mgr.controllerFor = (id, ref, space) => {
          const ctrl = origCtrl(id, ref, space);
          return Object.assign(ctrl, {
            navigate: async (url: string) => ({ url }),
            fill: async () => {},
            check: async () => {},
            click: async () => {},
          });
        };
        const pendingDemo = mgr.runOnboardingDemo();
        assert.equal(mgr.controlSummary(ONBOARDING_DEMO_ENV_ID).state, 'awaiting-approval');
        assert.equal(mgr.controlSummary(ONBOARDING_DEMO_ENV_ID).currentOrLastAction, '运行协作沙盘示例');
        assert.deepEqual(mgr.approveAgentControl(ONBOARDING_DEMO_ENV_ID), { approved: true });
        const approvedDemo = await pendingDemo;
        assert.ok(approvedDemo.sessionId);
        mgr.controllerFor = origCtrl;

        mgr.finishAgentSession(ONBOARDING_DEMO_ENV_ID, 'human');
        assert.equal(mgr.get(ONBOARDING_DEMO_ENV_ID)?.owner, 'none');
        assert.equal(mgr.get(ONBOARDING_DEMO_ENV_ID)?.spaces.find((s) => s.id === 'agent')?.owner, 'none');
      } finally {
        Date.now = origNow;
      }

      // 6. cleanupOnboardingDemo 清理演示环境
      assert.deepEqual(await mgr.cleanupOnboardingDemo(ONBOARDING_DEMO_ENV_ID), {
        removed: true,
        envId: ONBOARDING_DEMO_ENV_ID,
      });
      assert.equal(mgr.get(ONBOARDING_DEMO_ENV_ID), undefined);

      // 7. CAPACITY_BLOCKED 失败回滚：不留孤儿 warren-demo 垃圾环境
      await mgr.start('user-prod');
      mgr.applySettings({ ...store.appSettings(), maxRunning: 1, pinnedEnvIds: ['user-prod'] });
      await assert.rejects(
        () => mgr.runOnboardingDemo(),
        (err: Error & { code?: string }) => err.code === 'CAPACITY_BLOCKED',
      );
      assert.equal(mgr.get(ONBOARDING_DEMO_ENV_ID), undefined, 'start() 失败必须回滚删除新建的 warren-demo');

      // 8. EnvironmentManager 审批转发闭环
      assert.deepEqual(mgr.approveAgentControl('user-prod'), { approved: false });
      assert.deepEqual(mgr.rejectAgentControl('user-prod'), { rejected: false });
    } finally {
      mgr.shutdown();
    }
  } finally {
    hooks.deregister();
    await rm(dir, { recursive: true, force: true });
  }
});

void test('G1-W3 LeaseCoordinator 状态机锁：错误富化全分支、审批竞态、withInputContext 异常回收与自动接管', async () => {
  const h = createF18Harness({ controlPolicy: 'ask' });

  // 1. acquire / renew / assertWritable 全分支错误富化
  assert.throws(
    () => h.coordinator.assertWritable('alpha', undefined, 'agent'),
    (err: Error & { code?: string; reason?: string; details?: { hint?: string; remedy?: string } }) =>
      err.code === 'ENV_NOT_LEASED' &&
      err.reason === 'never_leased' &&
      err.details?.remedy === 'warren env acquire alpha',
  );
  assert.throws(
    () => h.coordinator.acquire('alpha', 'agent', 'A', 'person'),
    (err: Error & { code?: string }) => err.code === 'BAD_REQUEST',
  );

  const l1 = h.coordinator.acquire('alpha', 'agent', 'Agent-A', 'agent');
  // 同一 owner 无匹配 leaseId 抢租 -> ENV_BUSY（附剩余秒数与提示）
  assert.throws(
    () => h.coordinator.acquire('alpha', 'agent', 'Agent-B', 'agent'),
    (err: Error & { code?: string; details?: { data?: { holderLabel?: string; remainingSec?: number } } }) =>
      err.code === 'ENV_BUSY' &&
      err.details?.data?.holderLabel === 'Agent-A' &&
      typeof err.details?.data?.remainingSec === 'number',
  );
  // 同一 owner 带匹配 leaseId 续租成功，leaseId 不变
  const l1Renewed = h.coordinator.acquire('alpha', 'agent', 'Agent-A2', 'agent', l1.leaseId);
  assert.equal(l1Renewed.leaseId, l1.leaseId);
  assert.equal(l1Renewed.label, 'Agent-A2');

  // 人工持锁与 assertHumanAgentWritable 冲突
  assert.throws(
    () => h.coordinator.assertHumanAgentWritable('alpha'),
    (err: Error & { code?: string; details?: { data?: { holderOwner?: string } } }) =>
      err.code === 'ENV_BUSY' && err.details?.data?.holderOwner === 'agent',
  );

  // 过期 lease 断言 -> reason='expired'
  h.advanceMs(61_000);
  assert.throws(
    () => h.coordinator.assertWritable('alpha', l1.leaseId, 'agent'),
    (err: Error & { code?: string; reason?: string; details?: { remedy?: string } }) =>
      err.code === 'ENV_NOT_LEASED' && err.reason === 'expired' && err.details?.remedy === 'warren env acquire alpha',
  );

  // 仅剩托管会话（无写锁）时 assertHumanAgentWritable 仍报 sessionActive: true
  assert.throws(
    () => h.coordinator.assertHumanAgentWritable('alpha'),
    (err: Error & { code?: string; details?: { data?: { sessionActive?: boolean } } }) =>
      err.code === 'ENV_BUSY' && err.details?.data?.sessionActive === true,
  );

  // 人工接管跨 TTL 持久锁定：ask 拒 Agent 抢锁，auto 允许自动接管
  h.coordinator.takeover('alpha', 'human', 'agent');
  h.advanceMs(120_000);
  assert.throws(
    () => h.coordinator.acquire('alpha', 'agent', 'Retry', 'agent'),
    (err: Error & { code?: string; reason?: string; details?: { data?: { persistentTakeover?: boolean } } }) =>
      err.code === 'ENV_BUSY' && err.reason === 'user_takeover' && err.details?.data?.persistentTakeover === true,
  );
  h.setPolicy('auto');
  const autoLease = h.coordinator.acquire('alpha', 'agent', 'AutoAgent', 'agent');
  assert.equal(autoLease.owner, 'agent');
  assert.equal(h.coordinator.isHumanTakeover('alpha'), false);

  // 2. 审批等待竞态：新请求取消旧等待者，approveAgentControl 仅resolve新请求
  const wait1 = h.coordinator.waitForControlApproval('alpha', { label: 'First', action: 'click' }, 5_000);
  const wait2 = h.coordinator.waitForControlApproval('alpha', { label: 'Second', action: 'fill' }, 5_000);
  await assert.rejects(() => wait1, { code: 'APPROVAL_REJECTED' });
  assert.equal(h.coordinator.controlSummary('alpha').callerLabel, 'Second');
  assert.deepEqual(h.coordinator.approveAgentControl('alpha'), { approved: true });
  await wait2;

  // 3. withInputContext 隔离：后台临时挂载 -> 执行抛错时仍必 clearEmulatedViewport + detachBelow
  const steps: string[] = [];
  const fakeTabs = {
    showing: false,
    viewVisible: true,
    activeId: 't1',
    attachedBelow: false,
    attachBelow() {
      steps.push('attachBelow');
      return true;
    },
    detachBelow() {
      steps.push('detachBelow');
    },
    resolveRef: (ref: unknown) => (ref === 't1' ? 't1' : undefined),
    controller: () => ({
      evaluate: async () => ({ width: 0, height: 0 }),
      emulateViewport: async () => {
        steps.push('emulateViewport');
      },
      clearEmulatedViewport: async () => {
        steps.push('clearEmulatedViewport');
      },
    }),
    active: () => undefined,
  } as unknown as TabManager;
  const ctxCoordinator = new LeaseCoordinator({
    getEnvironment: () => undefined,
    getConfig: () => undefined,
    getControlPolicy: () => 'ask',
    getSpaceManager: () => fakeTabs,
    getSelectedId: () => 'other',
    getActiveSpace: () => 'agent',
    getViewVisible: () => true,
    getPageBounds: () => ({ x: 0, y: 0, width: 800, height: 600 }),
    getViewportSize: () => ({ width: 1024, height: 768 }),
    selectSpaceView: () => {},
    restoreDisplayedFocus: () => steps.push('restoreFocus'),
    touch: () => {},
    recordEvent: () => {},
    onChange: () => {},
    emitBusEvent: () => {},
    createShield: () => h.shield,
    attachAndRaiseShield: () => {},
    detachShield: () => {},
  });

  await assert.rejects(
    () =>
      ctxCoordinator.withInputContext(
        'alpha',
        'agent',
        't1',
        async () => {
          steps.push('run');
          throw new Error('BOOM');
        },
        { focusForInput: async () => void steps.push('focus') },
      ),
    /BOOM/,
  );
  assert.deepEqual(steps, [
    'attachBelow',
    'restoreFocus',
    'focus',
    'emulateViewport',
    'run',
    'clearEmulatedViewport',
    'detachBelow',
  ]);
  ctxCoordinator.dispose();
  h.coordinator.dispose();
});
