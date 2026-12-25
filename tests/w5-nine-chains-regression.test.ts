/**
 * F23.3 固化 9 条必测跨模块/跨进程回归链（零 skip、确定性隔离临时目录与真实 SQLite/协调器/RPC/组件链）。
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { after, describe } from 'node:test';
import { runCli } from '../bin/cli.mjs';
import { validateCliInvocation } from '../bin/commands.mjs';
import { createRpcClient } from '../bin/rpc-client.mjs';
import { fillSecretInto } from '../src/main/browser/fill-secret.ts';
import { BrowserController } from '../src/main/browser/controller.ts';
import { closeDatabases } from '../src/main/db.ts';
import { sanitizeAppSettingsPatch } from '../src/main/domain/approval.ts';
import { makeEvent } from '../src/main/domain/environment.ts';
import { captureStartupEnvSnapshot } from '../src/main/domain/effective-settings.ts';
import { CapacityBlockedError } from '../src/main/env/capacity-ledger.ts';
import { LeaseCoordinator, type ShieldLike, type TabManagerLike } from '../src/main/env/lease-coordinator.ts';
import { PageOps, type PageOpsTabManagerLike } from '../src/main/env/page-ops.ts';
import { PreviewCaptureQueue } from '../src/main/env/preview-capture-queue.ts';
import { resolvePreviewTarget, resolveWorkspaceView } from '../src/main/env/target-resolver.ts';
import { dispatchRpc, type DispatchDeps } from '../src/main/rpc/registry.ts';
import { Store } from '../src/main/store.ts';
import type { TabListItem } from '../src/main/tabs.ts';
import type { Environment, EnvironmentSpace, PageKey, TabState } from '../src/shared/types.ts';
import { createDualSpaceFixtureServer } from './smoke-electron/harness.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const VITEST_BIN = path.join(REPO_ROOT, 'node_modules', 'vitest', 'vitest.mjs');
const ELECTRON_STUB_KEY = Symbol.for('warren.w5.nineChains.electronStub');

const createdTempDirs: string[] = [];

function trackTempDir(dir: string): string {
  createdTempDirs.push(dir);
  return dir;
}

interface FakeWc extends EventEmitter {
  id: number;
  _url: string;
  _destroyed: boolean;
  _loading: boolean;
  _muted: boolean;
  _throttling: boolean;
  _pid: number;
  debugger: {
    isAttached(): boolean;
    attach(): void;
    detach(): void;
    sendCommand(): Promise<Record<string, never>>;
    on(): void;
    off(): void;
  };
  getURL(): string;
  getTitle(): string;
  isLoading(): boolean;
  isDestroyed(): boolean;
  isCurrentlyAudible(): boolean;
  isAudioMuted(): boolean;
  isDevToolsOpened(): boolean;
  isFocused(): boolean;
  getOSProcessId(): number;
  setWindowOpenHandler(): void;
  setAudioMuted(muted: boolean): void;
  setBackgroundThrottling(enabled: boolean): void;
  setZoomFactor(): void;
  getZoomFactor(): number;
  loadURL(url: string): Promise<void>;
  close(): void;
  focus(): void;
  send(): void;
  executeJavaScript(): Promise<undefined>;
  capturePage(): Promise<{ toPNG(): Buffer; isEmpty(): boolean }>;
}

interface ElectronStubState {
  nextWcId: number;
  nextPid: number;
  proxyDelayMs: number;
  inFlightPrepare: number;
  maxInFlightPrepare: number;
  onPrepareTick?: () => void;
  allWebContents: Map<number, FakeWc>;
}

function makeStubState(): ElectronStubState {
  return {
    nextWcId: 100,
    nextPid: 1000,
    proxyDelayMs: 25,
    inFlightPrepare: 0,
    maxInFlightPrepare: 0,
    allWebContents: new Map(),
  };
}

let hookDeregister: (() => void) | undefined;

function ensureElectronHook(): void {
  if (hookDeregister) return;
  const stubModuleSource = `
    import { EventEmitter } from 'node:events';
    const KEY = Symbol.for('warren.w5.nineChains.electronStub');
    const getState = () => globalThis[KEY];
    const makeWc = () => {
      const s = getState();
      const emitter = new EventEmitter();
      const wc = Object.assign(emitter, {
        id: s.nextWcId++,
        _url: '',
        _destroyed: false,
        _loading: false,
        _muted: false,
        _throttling: true,
        _pid: s.nextPid++,
        debugger: {
          isAttached: () => false,
          attach: () => {},
          detach: () => {},
          sendCommand: async () => ({}),
          on: () => {},
          off: () => {},
        },
        getURL() { return this._url; },
        getTitle() { return this._url || 'tab'; },
        isLoading() { return this._loading; },
        isDestroyed() { return this._destroyed; },
        isCurrentlyAudible: () => false,
        isAudioMuted() { return this._muted; },
        isDevToolsOpened: () => false,
        isFocused: () => false,
        getOSProcessId() { return this._pid; },
        setWindowOpenHandler: () => {},
        setAudioMuted(muted) { this._muted = muted; },
        setBackgroundThrottling(enabled) { this._throttling = enabled; },
        setZoomFactor: () => {},
        getZoomFactor: () => 1,
        async loadURL(url) {
          if (this._destroyed) return;
          this._url = url;
          this._loading = false;
          this.emit('did-stop-loading');
        },
        close() {
          if (this._destroyed) return;
          this._destroyed = true;
          this.emit('destroyed');
        },
        focus: () => {},
        send: () => {},
        executeJavaScript: async () => undefined,
        capturePage: async () => ({ toPNG: () => Buffer.alloc(0), isEmpty: () => true }),
      });
      s.allWebContents.set(wc.id, wc);
      return wc;
    };
    const makeSession = () => {
      const noop = () => {};
      return {
        getUserAgent: () => 'Mozilla/5.0 Chrome/130.0.0.0 Safari/537.36',
        setUserAgent: noop,
        setPermissionRequestHandler: noop,
        protocol: { handle: noop },
        async setProxy() {
          const s = getState();
          s.inFlightPrepare += 1;
          if (s.inFlightPrepare > s.maxInFlightPrepare) s.maxInFlightPrepare = s.inFlightPrepare;
          s.onPrepareTick?.();
          try {
            if (s.proxyDelayMs > 0) {
              await new Promise((r) => setTimeout(r, s.proxyDelayMs));
            }
            s.onPrepareTick?.();
          } finally {
            s.inFlightPrepare -= 1;
          }
        },
        setCertificateVerifyProc: noop,
        webRequest: {
          onBeforeRequest: noop,
          onBeforeSendHeaders: noop,
          onHeadersReceived: noop,
          onCompleted: noop,
          onErrorOccurred: noop,
          onSendHeaders: noop,
          onResponseStarted: noop,
          onBeforeRedirect: noop,
        },
        on: noop,
        off: noop,
        removeListener: noop,
        clearCache: async () => {},
        clearStorageData: async () => {},
        fetch: async () => ({ ok: false, status: 404, headers: { get: () => '' }, arrayBuffer: async () => new ArrayBuffer(0) }),
        extensions: {
          getAllExtensions: () => [],
          loadExtension: async () => ({ id: 'ext', name: 'ext' }),
          removeExtension: noop,
        },
      };
    };
    export const session = { fromPath: () => makeSession() };
    export class WebContentsView {
      constructor() { this.webContents = makeWc(); }
      setBounds() {}
      setVisible() {}
      setBackgroundColor() {}
      setBorderRadius() {}
    }
    export class BrowserWindow extends EventEmitter {
      constructor() {
        super();
        this.webContents = makeWc();
        this.contentView = { children: [], addChildView() {}, removeChildView() {} };
      }
      isDestroyed() { return false; }
      isVisible() { return false; }
      isFocused() { return false; }
      isMinimized() { return false; }
      getBounds() { return { x: 0, y: 0, width: 1200, height: 800 }; }
      getContentBounds() { return { x: 0, y: 0, width: 1200, height: 800 }; }
      loadURL() { return Promise.resolve(); }
      destroy() {}
    }
    export const Menu = { buildFromTemplate: () => ({ popup() {} }) };
    export const net = { fetch: async () => new Response('', { status: 200 }) };
    export const screen = {
      getDisplayMatching: () => ({ workArea: { x: 0, y: 0, width: 1440, height: 900 } }),
      getCursorScreenPoint: () => ({ x: 0, y: 0 }),
    };
    export default { session, WebContentsView, BrowserWindow, Menu, net, screen };
  `;
  const stubUrl = `data:text/javascript;base64,${Buffer.from(stubModuleSource).toString('base64')}`;
  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === 'electron') {
        return { url: stubUrl, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
  });
  hookDeregister = () => {
    hook.deregister();
    hookDeregister = undefined;
  };
}

function makeFakeWindow() {
  const dummyChildren: unknown[] = [];
  const wcEmitter = new EventEmitter();
  return {
    webContents: Object.assign(wcEmitter, {
      id: 9999,
      isDestroyed: () => false,
      isFocused: () => false,
      send: () => {},
    }),
    isDestroyed: () => false,
    isVisible: () => true,
    isFocused: () => false,
    isMinimized: () => false,
    getBounds: () => ({ x: 0, y: 0, width: 1280, height: 800 }),
    getContentBounds: () => ({ x: 0, y: 0, width: 1280, height: 800 }),
    getContentSize: () => [1280, 800],
    contentView: {
      children: dummyChildren,
      addChildView(view: unknown) {
        if (!dummyChildren.includes(view)) dummyChildren.push(view);
      },
      removeChildView(view: unknown) {
        const idx = dummyChildren.indexOf(view);
        if (idx !== -1) dummyChildren.splice(idx, 1);
      },
    },
    on: () => {},
    off: () => {},
  };
}

async function withIsolatedManager<T>(
  opts: { envVars?: NodeJS.ProcessEnv; maxRunning?: number; proxyDelayMs?: number },
  run: (ctx: {
    store: Store;
    manager: InstanceType<typeof import('../src/main/environments.ts').EnvironmentManager>;
    stubState: ElectronStubState;
    dispatchDeps: DispatchDeps;
    advanceMono: (ms: number) => void;
    peakRunning: () => number;
    resetPeak: () => void;
    applySettings: (patch: Record<string, unknown>) => void;
    dir: string;
  }) => Promise<T>,
): Promise<T> {
  ensureElectronHook();
  const stubState = makeStubState();
  if (opts.proxyDelayMs !== undefined) stubState.proxyDelayMs = opts.proxyDelayMs;
  const g = globalThis as Record<symbol, ElectronStubState | undefined>;
  const prevState = g[ELECTRON_STUB_KEY];
  g[ELECTRON_STUB_KEY] = stubState;

  const dir = trackTempDir(await mkdtemp(path.join(os.tmpdir(), 'warren-w5-chain-')));
  const store = new Store(dir);
  let manager: InstanceType<typeof import('../src/main/environments.ts').EnvironmentManager> | undefined;
  try {
    await store.load();
    store.setAppSettings({
      maxRunning: opts.maxRunning ?? 8,
      idleHibernateMinutes: 10,
      theme: 'dark',
      controlPolicy: 'ask',
    });
    await import('../src/main/browser/controller.ts');
    const { EnvironmentManager } = await import('../src/main/environments.ts');
    await new Promise<void>((r) => setImmediate(r));

    const startupEnv = captureStartupEnvSnapshot(opts.envVars ?? {});
    let monoClock = 10_000;
    let peak = 0;
    let managerRef: InstanceType<typeof EnvironmentManager> | undefined;
    const recordPeak = () => {
      if (!managerRef) return;
      const occupied = managerRef
        .list()
        .filter(
          (e) =>
            e.runtime?.phase === 'starting' ||
            e.runtime?.phase === 'waking' ||
            e.runtime?.phase === 'ready' ||
            e.runtime?.phase === 'hibernating' ||
            e.runtime?.phase === 'stopping',
        ).length;
      if (occupied > peak) peak = occupied;
    };
    manager = new EnvironmentManager(store, makeFakeWindow() as never, recordPeak, {
      startupEnv,
      monoNow: () => monoClock,
    });
    managerRef = manager;
    stubState.onPrepareTick = recordPeak;

    const applySettings = (patch: Record<string, unknown>) => {
      const sanitized = sanitizeAppSettingsPatch(patch);
      const nextStored = Object.keys(sanitized).length > 0 ? store.setAppSettings(sanitized) : store.appSettings();
      manager!.applySettings(nextStored, {
        respectEnvOverrides: true,
        lruEvictActionExplicit: sanitized.lruEvictAction !== undefined,
      });
    };

    const dispatchDeps: DispatchDeps = {
      manager,
      store,
      plugins: {} as DispatchDeps['plugins'],
      isPackaged: false,
      quit: () => {},
    };

    return await run({
      store,
      manager,
      stubState,
      dispatchDeps,
      advanceMono: (ms) => {
        monoClock += ms;
      },
      peakRunning: () => peak,
      resetPeak: () => {
        peak = 0;
        stubState.maxInFlightPrepare = 0;
      },
      applySettings,
      dir,
    });
  } finally {
    manager?.shutdown();
    store.database.close();
    closeDatabases();
    await rm(dir, { recursive: true, force: true });
    if (prevState === undefined) delete g[ELECTRON_STUB_KEY];
    else g[ELECTRON_STUB_KEY] = prevState;
  }
}

function dumpAllSqliteStrings(store: Store): string[] {
  const db = store.database;
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .all() as Array<{ name: string }>;
  const out: string[] = [];
  for (const { name } of tables) {
    const quoted = `"${name.replace(/"/g, '""')}"`;
    const rows = db.prepare(`SELECT * FROM ${quoted}`).all() as Array<Record<string, unknown>>;
    for (const row of rows) out.push(JSON.stringify(row));
  }
  return out;
}

function extractBashBlocks(markdown: string): string[] {
  return [...markdown.matchAll(/```(?:bash|sh)\n([\s\S]*?)```/g)].map((m) => m[1]!);
}

function extractWarrenCommands(block: string): string[] {
  const cmds: string[] = [];
  let heredoc: string | null = null;
  for (const raw of block.split(/\r?\n/)) {
    const trimmed = raw.trim();
    if (heredoc) {
      if (trimmed === heredoc) heredoc = null;
      continue;
    }
    if (!trimmed || trimmed.startsWith('#')) continue;
    const heredocMatch = trimmed.match(/<<'?([A-Z_]+)'?$/);
    if (heredocMatch) heredoc = heredocMatch[1]!;
    const cleaned = trimmed.replace(/\s*<<'?[A-Z_]+'?$/, '').replace(/\s+#.*$/, '');
    if (cleaned.startsWith('warren ') || /^LEASE_ID=\$\(warren\s/.test(cleaned)) cmds.push(cleaned);
  }
  return cmds;
}

function splitBashTokens(line: string): string[] {
  const tokens: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  let escaping = false;
  for (const ch of line) {
    if (escaping) {
      cur += ch;
      escaping = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      escaping = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (cur) {
        tokens.push(cur);
        cur = '';
      }
      continue;
    }
    cur += ch;
  }
  if (cur) tokens.push(cur);
  return tokens;
}

async function captureOutput<T>(fn: () => Promise<T>): Promise<{ result: T; stdout: string; stderr: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const origWrite = process.stdout.write.bind(process.stdout);
  const origLog = console.log;
  const origErr = console.error;
  process.stdout.write = ((chunk: unknown) => {
    out.push(String(chunk));
    return true;
  }) as typeof process.stdout.write;
  console.log = (...args: unknown[]) => out.push(`${args.map(String).join(' ')}\n`);
  console.error = (...args: unknown[]) => err.push(`${args.map(String).join(' ')}\n`);
  try {
    const result = await fn();
    return { result, stdout: out.join(''), stderr: err.join('') };
  } finally {
    process.stdout.write = origWrite;
    console.log = origLog;
    console.error = origErr;
  }
}

interface VitestAssertionResult {
  fullName: string;
  status: string;
}

interface VitestJsonReport {
  numTotalTests: number;
  numPassedTests: number;
  numFailedTests: number;
  numPendingTests: number;
  testResults: Array<{
    name: string;
    status: string;
    assertionResults: VitestAssertionResult[];
  }>;
}

let cachedVitestReportPromise: Promise<VitestJsonReport> | undefined;

function getSharedUiVitestReport(): Promise<VitestJsonReport> {
  if (cachedVitestReportPromise) return cachedVitestReportPromise;
  cachedVitestReportPromise = (async () => {
    const dir = trackTempDir(mkdtempSync(path.join(os.tmpdir(), 'warren-w5-vitest-')));
    const outFile = path.join(dir, 'report.json');
    const files = [
      'tests/ui/w1-inspector-and-fleet-target.test.tsx',
      'tests/ui/w1-receipt-and-atomic-create.test.tsx',
      'tests/ui/w3-fleet-priority-and-a11y.test.tsx',
    ];
    try {
      await new Promise<void>((resolve, reject) => {
        const child = spawn(
          process.execPath,
          [VITEST_BIN, 'run', ...files, '--reporter=json', `--outputFile=${outFile}`],
          {
            cwd: REPO_ROOT,
            stdio: ['ignore', 'ignore', 'pipe'],
          },
        );
        let stderr = '';
        const timer = setTimeout(() => {
          child.kill('SIGKILL');
          reject(new Error('Vitest UI 回归链超时（60s）'));
        }, 60_000);
        timer.unref?.();
        child.stderr?.on('data', (chunk: Buffer) => {
          stderr = `${stderr}${chunk.toString('utf8')}`.slice(-4096);
        });
        child.once('error', (err) => {
          clearTimeout(timer);
          reject(err);
        });
        child.once('exit', (code) => {
          clearTimeout(timer);
          if (code === 0) resolve();
          else reject(new Error(`Vitest 失败 exitCode=${String(code)}: ${stderr}`));
        });
      });
      const report = JSON.parse(readFileSync(outFile, 'utf8')) as VitestJsonReport;
      assert.equal(report.numFailedTests, 0, '关联 UI 套件不得存在失败用例');
      assert.equal(report.numPendingTests, 0, '关联 UI 套件严禁 skip 任何用例');
      return report;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  })();
  return cachedVitestReportPromise;
}

function assertVitestSuiteContainsPassing(report: VitestJsonReport, fileSuffix: string, namePattern: RegExp): void {
  const fileResult = report.testResults.find((item) => item.name.endsWith(fileSuffix));
  assert.ok(fileResult, `Vitest 报告缺少文件: ${fileSuffix}`);
  assert.equal(fileResult.status, 'passed', `Vitest 文件未通过: ${fileSuffix}`);
  const matched = fileResult.assertionResults.filter((a) => namePattern.test(a.fullName));
  assert.ok(matched.length >= 1, `${fileSuffix} 未命中断言用例: ${String(namePattern)}`);
  for (const item of matched) {
    assert.equal(item.status, 'passed', `用例未通过（禁止 skip）: ${item.fullName} -> ${item.status}`);
  }
}

after(() => {
  hookDeregister?.();
  closeDatabases();
  for (const dir of createdTempDirs) {
    assert.equal(existsSync(dir), false, `临时目录未清理干净: ${dir}`);
  }
});

describe('F23.3 9 条跨模块/跨进程回归链固化套件', () => {
  test('Chain 1 (F01): 三份核心文档 Quickstart 自动租约与显式 --lease 链实跑隔离 RPC 且漏传精准报 ENV_BUSY', async () => {
    const manifest = JSON.parse(
      readFileSync(path.join(REPO_ROOT, 'docs', 'examples', 'quickstart-manifest.json'), 'utf8'),
    ) as {
      autoLease: { commands: string[] };
      explicitLease: { commands: string[] };
    };

    for (const rel of ['README.zh-CN.md', 'README.md', 'skills/warren/SKILL.md']) {
      const text = readFileSync(path.join(REPO_ROOT, rel), 'utf8');
      for (const cmd of manifest.autoLease.commands) {
        assert.ok(text.includes(cmd), `${rel} 缺少 autoLease 命令: ${cmd}`);
      }
      for (const cmd of manifest.explicitLease.commands) {
        assert.ok(text.includes(cmd), `${rel} 缺少 explicitLease 命令: ${cmd}`);
      }
      for (const block of extractBashBlocks(text)) {
        for (const cmd of extractWarrenCommands(block)) {
          if (!cmd.startsWith('warren ')) continue;
          const check = validateCliInvocation(splitBashTokens(cmd).slice(1));
          assert.equal(check.ok, true, `${rel} 命令非法: ${cmd} -> ${check.reason ?? ''}`);
        }
      }
    }

    const dir = trackTempDir(mkdtempSync(path.join(os.tmpdir(), 'warren-w5-c1-')));
    const socketPath = path.join(dir, 'envd.sock');
    const runtimeFile = path.join(dir, 'runtime.json');
    const store = new Store(dir);
    await store.load();
    const shield: ShieldLike & { attached: boolean } = {
      attached: false,
      setCallerLabel() {},
      setVisible() {},
      setBounds() {},
      destroy() {
        this.attached = false;
      },
    };
    const fakeTabs: TabManagerLike = {
      showing: true,
      viewVisible: true,
      activeId: 't1',
      attachBelow: () => false,
      detachBelow: () => {},
      resolveRef: () => 't1',
      controller: () => undefined as never,
      active: () => undefined as never,
    };
    let coordinator!: LeaseCoordinator;
    const running = new Set<string>();
    coordinator = new LeaseCoordinator({
      getEnvironment: (id) => {
        const cfg = store.get(id);
        if (!cfg) return undefined;
        const lease = coordinator?.liveLease(id);
        return {
          ...cfg,
          status: running.has(id) ? 'running' : 'stopped',
          owner: lease?.owner ?? 'none',
          leaseId: lease?.leaseId,
          leaseExpiresAt: lease?.expiresAt,
          activeSpaceId: 'agent',
          spaces: [],
        } as Environment;
      },
      getConfig: (id) => store.configFor(id),
      getControlPolicy: () => 'ask',
      getSpaceManager: () => fakeTabs,
      getSelectedId: () => undefined,
      getActiveSpace: () => 'agent',
      getViewVisible: () => true,
      getPageBounds: () => ({ x: 0, y: 0, width: 1280, height: 800 }),
      getViewportSize: () => ({ width: 1280, height: 800 }),
      selectSpaceView: () => {},
      restoreDisplayedFocus: () => {},
      touch: () => {},
      recordEvent: (type, message, actor, environmentId) => {
        store.record(makeEvent(type, message, actor, environmentId));
      },
      onChange: () => {},
      emitBusEvent: () => {},
      createShield: () => shield,
      attachAndRaiseShield: () => {
        shield.attached = true;
      },
      detachShield: () => {
        shield.attached = false;
      },
    });

    let navCount = 0;
    const server = net.createServer((socket) => {
      let buf = '';
      socket.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        const idx = buf.indexOf('\n');
        if (idx < 0) return;
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        const req = JSON.parse(line) as { id: string; method: string; params?: Record<string, unknown> };
        const p = req.params ?? {};
        const envId = String(p.id ?? 'quickstart');
        try {
          let result: unknown = { ok: true };
          switch (req.method) {
            case 'env.create':
              result = store.create({
                id: envId,
                startUrl: typeof p.startUrl === 'string' ? p.startUrl : undefined,
                createdBy: 'agent',
              });
              break;
            case 'env.start':
              running.add(envId);
              result = { id: envId, status: 'running' };
              break;
            case 'env.acquire':
              result = coordinator.acquire(
                envId,
                'agent',
                typeof p.label === 'string' ? p.label : 'cli',
                'agent',
                typeof p.leaseId === 'string' ? p.leaseId : undefined,
              );
              break;
            case 'env.renew':
              result = coordinator.renew(envId, String(p.leaseId ?? ''));
              break;
            case 'env.release':
              coordinator.release(envId, String(p.leaseId ?? ''), 'agent', { keepSession: Boolean(p.keepSession) });
              break;
            case 'env.finish':
              result = { ok: true, ...coordinator.finishAgentSession(envId, 'agent') };
              break;
            case 'browser.navigate':
              coordinator.assertWritable(envId, typeof p.leaseId === 'string' ? p.leaseId : undefined, 'agent');
              navCount += 1;
              result = { url: p.url, navigation: 'navigated' };
              break;
            case 'browser.read':
              result = { url: 'warren://newtab', title: 'New Tab', text: 'ready' };
              break;
            case 'browser.snapshot':
              result = { url: 'warren://newtab', title: 'New Tab', nodes: [] };
              break;
            case 'browser.batch':
              coordinator.assertWritable(envId, typeof p.leaseId === 'string' ? p.leaseId : undefined, 'agent');
              result = {
                ok: true,
                results: [{ step: 1, cmd: 'snapshot', ok: true, outcome: 'succeeded' }],
                summary: {
                  totalSteps: 1,
                  succeededSteps: [1],
                  failedSteps: [],
                  skippedSteps: [],
                  unknownSteps: [],
                  stopReason: 'completed',
                  finalTarget: { url: 'warren://newtab', title: 'New Tab' },
                },
              };
              break;
            case 'exec.state.get':
              result = { state: {} };
              break;
          }
          socket.write(`${JSON.stringify({ id: req.id, ok: true, result })}\n`);
        } catch (err) {
          const e = err as Error & { code?: string; reason?: string; details?: Record<string, unknown> };
          socket.write(
            `${JSON.stringify({
              id: req.id,
              ok: false,
              error: { code: e.code ?? 'INTERNAL', message: e.message, reason: e.reason, details: e.details },
            })}\n`,
          );
        }
      });
    });

    await new Promise<void>((resolve) => server.listen(socketPath, () => resolve()));
    writeFileSync(runtimeFile, JSON.stringify({ socketPath, token: 'w5-token' }), 'utf8');
    try {
      const rpc = createRpcClient({ runtimeFile, callerLabel: 'w5-c1' });
      for (const cmd of manifest.autoLease.commands) {
        const res = await captureOutput(() => runCli(splitBashTokens(cmd).slice(1), { rpc }));
        assert.equal(res.result, 0, `autoLease 失败: ${cmd}\n${res.stderr}`);
      }
      assert.equal(store.get('quickstart')?.id, 'quickstart');
      assert.equal(coordinator.liveLease('quickstart'), undefined);
      assert.equal(coordinator.agentSession('quickstart'), undefined);
      assert.equal(shield.attached, false);

      let leaseId = '';
      for (const rawCmd of manifest.explicitLease.commands) {
        const acq = rawCmd.match(/^LEASE_ID=\$\((warren .+?) \| node -e ("(?:\\.|[^"])*")\)$/);
        if (acq) {
          const acqRes = await captureOutput(() => runCli(splitBashTokens(acq[1]!).slice(1), { rpc }));
          assert.equal(acqRes.result, 0);
          leaseId = execFileSync(process.execPath, ['-e', JSON.parse(acq[2]!) as string], {
            input: acqRes.stdout,
            encoding: 'utf8',
          }).trim();
          assert.ok(leaseId.length > 8);
          // 显式租约持有期间漏传 --lease 必报 ENV_BUSY 且不诱导二次 acquire、不泄露 leaseId
          const navBeforeBusy = navCount;
          let busyErr: (Error & { code?: string; details?: { hint?: string; remedy?: string } }) | undefined;
          try {
            await captureOutput(() => runCli(['browser', 'open', 'quickstart', 'warren://newtab'], { rpc }));
          } catch (err) {
            busyErr = err as Error & { code?: string; details?: { hint?: string; remedy?: string } };
          }
          assert.equal(busyErr?.code, 'ENV_BUSY');
          assert.equal(navCount, navBeforeBusy);
          assert.doesNotMatch(busyErr?.details?.remedy ?? '', /env acquire/);
          assert.equal(busyErr?.message.includes(leaseId), false);
          assert.equal((busyErr?.details?.hint ?? '').includes(leaseId), false);
          continue;
        }
        const resolved = rawCmd.replaceAll('$LEASE_ID', leaseId);
        const argv = splitBashTokens(resolved).slice(1);
        const run = await captureOutput(() =>
          runCli(argv, {
            rpc,
            readStdin: async () => (argv[0] === 'batch' ? 'snapshot -i\n' : 'emitResult({ ok: true });\n'),
          }),
        );
        assert.equal(run.result, 0, `explicitLease 失败: ${resolved}\n${run.stderr}`);
      }
      assert.equal(coordinator.liveLease('quickstart'), undefined);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      store.database.close();
      closeDatabases();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('Chain 2 (F02/F03): Person (/person) ↔ Agent (/agent) 双空间切换零串页且 agent-task 绝不拿 Person 顶替', async () => {
    const dir = trackTempDir(mkdtempSync(path.join(os.tmpdir(), 'warren-w5-c2-')));
    const fixture = await createDualSpaceFixtureServer();
    try {
      const personHtml = await (await fetch(fixture.urls.person)).text();
      const agentHtml = await (await fetch(fixture.urls.agent)).text();
      assert.match(personHtml, /#dc2626/);
      assert.match(agentHtml, /#2563eb/);

      const personTab: TabState = {
        id: 'p1',
        space: 'person',
        title: 'Person Space Fixture',
        url: fixture.urls.person,
        loading: false,
        audible: false,
        muted: false,
        documentVersion: 1,
        createdAt: new Date().toISOString(),
      };
      const agentTab: TabState = {
        id: 'a1',
        space: 'agent',
        title: 'Agent Space Fixture',
        url: fixture.urls.agent,
        loading: false,
        audible: false,
        muted: false,
        documentVersion: 2,
        createdAt: new Date().toISOString(),
      };
      const spacesWithAgent: EnvironmentSpace[] = [
        { id: 'person', label: '我的空间', owner: 'human', activeTabId: 'p1', tabs: [personTab] },
        { id: 'agent', label: 'Agent 空间', owner: 'agent', activeTabId: 'a1', tabs: [agentTab] },
      ];
      const viewPerson = resolveWorkspaceView(
        { envId: 'e2', runId: 'r1', status: 'running', activeSpaceId: 'person', spaces: spacesWithAgent },
        { layoutMode: 'single' },
      );
      const viewAgent = resolveWorkspaceView(
        { envId: 'e2', runId: 'r1', status: 'running', activeSpaceId: 'agent', spaces: spacesWithAgent },
        { layoutMode: 'single' },
      );
      assert.equal(viewPerson.inspectorTarget.status, 'present');
      assert.equal(viewAgent.inspectorTarget.status, 'present');
      assert.equal(viewPerson.inspectorTarget.key.spaceId, 'person');
      assert.equal(viewAgent.inspectorTarget.key.spaceId, 'agent');
      assert.notEqual(viewPerson.inspectorTarget.key.tabId, viewAgent.inspectorTarget.key.tabId);

      // Agent 无标签时巡检 agent-task 必须返回 absent(space-has-no-tab)，绝不拿 Person 顶替
      const spacesNoAgent: EnvironmentSpace[] = [
        { id: 'person', label: '我的空间', owner: 'human', activeTabId: 'p1', tabs: [personTab] },
        { id: 'agent', label: 'Agent 空间', owner: 'none', tabs: [] },
      ];
      const agentPreview = resolvePreviewTarget(
        { envId: 'e2', runId: 'r1', status: 'running', activeSpaceId: 'person', spaces: spacesNoAgent },
        'agent-task',
      );
      assert.deepEqual(agentPreview, {
        status: 'absent',
        envId: 'e2',
        spaceId: 'agent',
        reason: 'space-has-no-tab',
      });

      // 联动验证真实 telemetry-store 迟到旧 PageKey 快照丢弃（Vitest happy-dom）
      const report = await getSharedUiVitestReport();
      assertVitestSuiteContainsPassing(report, 'w1-inspector-and-fleet-target.test.tsx', /迟到/);
    } finally {
      await fixture.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('Chain 3 (F04): WARREN_MAX_RUNNING=2 下改浅色主题/色板/更新频率零重配且保持 2 running + 1 dormant', async () => {
    await withIsolatedManager({ envVars: { WARREN_MAX_RUNNING: '2' }, maxRunning: 8 }, async (ctx) => {
      assert.equal(ctx.manager.maxRunning, 2);
      const beforeReconfig = ctx.manager.reconfigureStats();
      ctx.applySettings({
        theme: 'light',
        skinOverrides: { light: { accent: '#2563eb' } },
        updateInterval: '6h',
      });
      assert.deepEqual(ctx.manager.reconfigureStats(), beforeReconfig, '外观与更新频率修改不得重配调度器');
      assert.equal(ctx.manager.maxRunning, 2);

      for (const id of ['c3-a', 'c3-b', 'c3-c']) {
        ctx.manager.create({ id, name: id, headed: false, createdBy: 'human' });
        await ctx.manager.start(id);
        ctx.advanceMono(1_000);
      }
      const running = ctx.manager.list().filter((e) => e.status === 'running');
      const dormant = ctx.manager.list().filter((e) => e.status === 'dormant');
      assert.equal(running.length, 2);
      assert.equal(dormant.length, 1);
      assert.equal(dormant[0]?.id, 'c3-a');
      assert.ok(ctx.peakRunning() <= 2);
    });
  });

  test('Chain 4 (F05): 上限 2 下 Promise.all 并发启动 4 个峰值 <= 2 终态恰好 2，全受保护时抛 CAPACITY_BLOCKED', async () => {
    await withIsolatedManager(
      { envVars: { WARREN_MAX_RUNNING: '2' }, maxRunning: 8, proxyDelayMs: 25 },
      async (ctx) => {
        const ids = ['c4-1', 'c4-2', 'c4-3', 'c4-4'];
        for (const id of ids) ctx.manager.create({ id, name: id, headed: false, createdBy: 'human' });

        ctx.resetPeak();
        await Promise.all(ids.map((id) => ctx.manager.start(id)));
        assert.ok(ctx.stubState.maxInFlightPrepare >= 2, '并发启动应真实重叠');
        assert.ok(ctx.peakRunning() <= 2, `峰值 ${ctx.peakRunning()} 必须 <= 2`);
        const runningIds = ctx.manager
          .list()
          .filter((e) => e.status === 'running')
          .map((e) => e.id);
        assert.equal(runningIds.length, 2);
        assert.equal(ctx.manager.list().filter((e) => e.status === 'dormant').length, 2);

        // 2 个槽位全部受保护（pinned + edited）
        const [r1, r2] = runningIds;
        ctx.applySettings({ pinnedEnvIds: [r1!] });
        const r2Tab = ctx.manager.tabsOf(r2!, 'person')[0]!;
        const r2Wc = [...ctx.stubState.allWebContents.values()].find(
          (wc) => wc.getURL() === r2Tab.url && !wc.isDestroyed(),
        )!;
        assert.equal(ctx.manager.markWebContentsEdited(r2Wc.id), true);

        const thirdId = ids.find((id) => id !== r1 && id !== r2)!;
        ctx.manager.stop(thirdId);
        await assert.rejects(
          () => ctx.manager.start(thirdId),
          (err: unknown) => err instanceof CapacityBlockedError && err.code === 'CAPACITY_BLOCKED',
        );
        assert.equal(ctx.manager.get(r1!)?.status, 'running');
        assert.equal(ctx.manager.get(r2!)?.status, 'running');
      },
    );
  });

  test('Chain 5 (F06): 脏状态 edited 阻止自动/LRU/批量休眠，confirmToken 代际失效、CLI 需 --discard-unsaved 且金丝雀零落盘', async () => {
    await withIsolatedManager({ envVars: { WARREN_MAX_RUNNING: '2' }, maxRunning: 2 }, async (ctx) => {
      ctx.manager.create({ id: 'dirty-env', name: 'dirty', headed: false, createdBy: 'human' });
      ctx.manager.create({ id: 'peer-env', name: 'peer', headed: false, createdBy: 'human' });
      ctx.manager.create({ id: 'third-env', name: 'third', headed: false, createdBy: 'human' });
      await ctx.manager.start('dirty-env');
      await ctx.manager.start('peer-env');

      const canary = 'CANARY_W5_SENSITIVE_DRAFT_778899';
      await fillSecretInto(
        {
          manager: ctx.manager,
          environmentId: 'dirty-env',
          space: 'person',
          controller: {
            currentUrl: () => 'https://example.test/form',
            handleAutoDialogIfNeeded: async () => ({ handled: false }),
            assertNoDialog: () => {},
            fill: async () => ({ ok: true }),
          } as unknown as Parameters<typeof fillSecretInto>[0]['controller'],
        },
        { kind: 'css', selector: '#secret' },
        canary,
      );
      assert.equal(ctx.manager.get('dirty-env')?.editDirtiness, 'edited');

      // 阻止闲置/批量自动休眠（peer-env 干净会被回收，dirty-env 必须存活）
      ctx.advanceMono(30 * 60_000);
      const hibernated = ctx.manager.hibernateBackground();
      assert.equal(hibernated.includes('dirty-env'), false);
      assert.equal(ctx.manager.get('dirty-env')?.status, 'running');

      // 恢复 peer-env 并固定之，此时 2 个槽位为 [dirty-env(edited), peer-env(pinned)]，启动第 3 个必触发 LRU 拦截抛 CAPACITY_BLOCKED
      if (ctx.manager.isDormant('peer-env')) ctx.manager.wake('peer-env');
      ctx.applySettings({ pinnedEnvIds: ['peer-env'] });
      assert.equal(ctx.manager.get('peer-env')?.status, 'running');
      assert.equal(ctx.manager.get('dirty-env')?.status, 'running');
      await assert.rejects(
        () => ctx.manager.start('third-env'),
        (err: unknown) => err instanceof CapacityBlockedError && err.code === 'CAPACITY_BLOCKED',
      );
      assert.equal(ctx.manager.get('dirty-env')?.status, 'running');

      // 手动休眠要求 confirmToken，且新编辑使旧 token 失效
      const g1 = ctx.manager.hibernateWithGuard('dirty-env', 'manual');
      assert.equal(g1.ok, false);
      assert.equal(g1.blockedReason, 'unsaved-edits');
      assert.ok(g1.confirmToken);

      const dirtyTab = ctx.manager.tabsOf('dirty-env', 'person')[0]!;
      const dirtyWc = [...ctx.stubState.allWebContents.values()].find(
        (wc) => wc.getURL() === dirtyTab.url && !wc.isDestroyed(),
      )!;
      assert.equal(ctx.manager.markWebContentsEdited(dirtyWc.id), true);

      const g2 = ctx.manager.hibernateWithGuard('dirty-env', 'manual', {
        discardUnsaved: true,
        confirmToken: g1.confirmToken,
      });
      assert.equal(g2.ok, false);
      assert.equal(g2.blockedReason, 'unsaved-edits');
      assert.ok(g2.confirmToken && g2.confirmToken !== g1.confirmToken);

      // CLI/RPC 不带 discardUnsaved 拒绝休眠
      await assert.rejects(
        () => dispatchRpc(ctx.dispatchDeps, 'env.hibernate', { id: 'dirty-env' }),
        (err: Error & { code?: string }) => err.code === 'ENV_HAS_UNSAVED_EDITS',
      );
      assert.equal(ctx.manager.get('dirty-env')?.status, 'running');

      // 带最新 confirmToken 放行休眠
      assert.deepEqual(
        ctx.manager.hibernateWithGuard('dirty-env', 'manual', {
          discardUnsaved: true,
          confirmToken: g2.confirmToken,
        }),
        { ok: true },
      );
      assert.equal(ctx.manager.isDormant('dirty-env'), true);

      // 金丝雀零落盘审计
      for (const row of dumpAllSqliteStrings(ctx.store)) {
        assert.equal(row.includes(canary), false, 'SQLite 全库严禁落盘金丝雀敏感词');
      }
    });
  });

  test('Chain 6 (F08): 分组并发删除导致 env.create 单事务回滚报 GROUP_NOT_FOUND 零孤儿行，改选有效分组原 ID 一次成功', async () => {
    const dir = trackTempDir(await mkdtemp(path.join(os.tmpdir(), 'warren-w5-c6-')));
    const store = new Store(dir);
    try {
      await store.load();
      const doomed = store.createGroup({ id: 'grp-doomed', name: '即将删除' });
      store.removeGroup(doomed.id);

      assert.throws(
        () =>
          store.create({
            id: 'race-env',
            name: '竞态环境',
            groupId: doomed.id,
            operationId: 'op-w5-fail',
            createdBy: 'human',
          }),
        (err: Error & { code?: string }) => err.code === 'GROUP_NOT_FOUND',
      );
      const envRows = Number(
        (store.database.prepare('SELECT COUNT(*) AS n FROM environments').get() as { n: number }).n,
      );
      const dedupRows = Number(
        (store.database.prepare('SELECT COUNT(*) AS n FROM command_dedup').get() as { n: number }).n,
      );
      assert.equal(envRows, 0, '回滚后不得残留未分组孤儿环境行');
      assert.equal(dedupRows, 0, '回滚后不得残留去重记录');

      const valid = store.createGroup({ id: 'grp-valid', name: '有效分组' });
      const created = store.create({
        id: 'race-env',
        name: '竞态环境',
        groupId: valid.id,
        operationId: 'op-w5-ok',
        createdBy: 'human',
      });
      assert.equal(created.id, 'race-env');
      assert.equal(created.groupId, 'grp-valid');
    } finally {
      store.database.close();
      closeDatabases();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('Chain 7 (F09): 设置被拒零成功提示+单错误提示+草稿保留+主题回滚；reloadTab 遇失效标签原活动标签零刷新', async () => {
    let activeReloads = 0;
    const events: unknown[] = [];
    const fakeTabs: PageOpsTabManagerLike = {
      activeId: 't-active',
      active: () => undefined,
      peekActive: () => undefined,
      peekController: () => undefined,
      controller: () => undefined,
      controllerFor: () => undefined,
      activeState: () => undefined,
      setViewport: () => {},
      reload: (ref, options) => {
        if (ref === 't-active') {
          activeReloads += 1;
          return {
            id: 't-active',
            shortRef: 't1',
            space: 'person',
            title: 'active',
            url: 'https://example.test',
            loading: true,
            audible: false,
            muted: false,
            active: true,
            createdAt: '',
          } satisfies TabListItem;
        }
        if (ref === 't-stale' && options?.expectedDocumentVersion === 1) {
          throw Object.assign(new Error('TARGET_CHANGED'), { code: 'TARGET_CHANGED' });
        }
        throw Object.assign(new Error('TAB_NOT_FOUND'), { code: 'TAB_NOT_FOUND' });
      },
    };
    const pageOps = new PageOps({
      store: {
        domainPref: () => undefined,
        setDomainPref: () => ({ envId: 'e7', origin: 'https://example.test', zoomFactor: 1, updatedAt: '' }),
        record: (event) => {
          events.push(event);
          return event;
        },
      },
      getSpaceManager: () => fakeTabs,
      getActiveSpace: () => 'person',
      getContainerRect: () => ({ x: 0, y: 0, width: 1280, height: 800 }),
      onGeometryChanged: () => {},
      ensureController: () => {
        throw new Error('不应触发');
      },
      newTab: () => {
        throw new Error('不应触发');
      },
      inspectAt: () => {},
      leases: {
        assertHumanAgentWritable: () => {},
        canHumanNavigate: () => true,
      },
      onChange: () => {},
    });

    await assert.rejects(
      () => pageOps.reloadTab('e7', 'person', 't-stale', { expectedDocumentVersion: 1 }),
      (err: Error & { code?: string }) => err.code === 'TARGET_CHANGED',
    );
    await assert.rejects(
      () => pageOps.reloadTab('e7', 'person', 't-missing'),
      (err: Error & { code?: string }) => err.code === 'TAB_NOT_FOUND',
    );
    assert.equal(activeReloads, 0, '失效标签刷新失败时原活动标签 reload 次数必须严格 === 0');
    assert.equal(events.length, 0);

    const report = await getSharedUiVitestReport();
    assertVitestSuiteContainsPassing(report, 'w1-receipt-and-atomic-create.test.tsx', /JSON 导入失败/);
    assertVitestSuiteContainsPassing(report, 'w1-receipt-and-atomic-create.test.tsx', /恢复默认色板失败/);
    assertVitestSuiteContainsPassing(report, 'w1-receipt-and-atomic-create.test.tsx', /右键普通刷新与强刷/);
  });

  test('Chain 8 (F14): 巡检筛选 RadioGroup ArrowRight/ArrowLeft 首尾循环迁移焦点与 aria-checked 且轮询零刷屏 aria-live', async () => {
    const report = await getSharedUiVitestReport();
    assertVitestSuiteContainsPassing(report, 'w3-fleet-priority-and-a11y.test.tsx', /F14：RadioGroup/);
  });

  test('Chain 9 (F15): 隐藏/最小化/筛空[]/滚出视口持续 >= 18s 自动抓图严格为 0，后台 Agent screenshot 正常成功', async () => {
    interface TimerTask {
      id: number;
      at: number;
      fn: () => void;
      cancelled: boolean;
    }
    const makeKey = (envId: string): PageKey => ({
      envId,
      runId: 'run-1',
      spaceId: 'agent',
      tabId: `tab-${envId}`,
      documentVersion: 1,
    });

    const REAL_1X1_PNG_BASE64 =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    const REAL_1X1_PNG_BYTES = Buffer.from(REAL_1X1_PNG_BASE64, 'base64');
    const REAL_1X1_PNG_SHA256 = createHash('sha256').update(REAL_1X1_PNG_BYTES).digest('hex');

    const cases = ['hide', 'minimize', 'empty', 'offscreen'] as const;
    for (const mode of cases) {
      let nowMs = 1_000_000;
      let nextTimerId = 1;
      const timers: TimerTask[] = [];
      let captureCalls = 0;
      let uiCapturePageCalls = 0;
      let cdpScreenshotCalls = 0;
      let screenshotContextCalls = 0;
      let debuggerAttached = false;

      const agentWc = Object.assign(new EventEmitter(), {
        id: 7000,
        getURL: () => 'https://example.test/bg',
        getTitle: () => 'bg',
        isDestroyed: () => false,
        debugger: {
          isAttached: () => debuggerAttached,
          attach: () => {
            debuggerAttached = true;
          },
          detach: () => {
            debuggerAttached = false;
          },
          sendCommand: async (method: string) => {
            if (method === 'Page.captureScreenshot') {
              cdpScreenshotCalls += 1;
              return { data: REAL_1X1_PNG_BASE64 };
            }
            return {};
          },
          on: () => {},
          off: () => {},
        },
        capturePage: async () => {
          uiCapturePageCalls += 1;
          return {
            isEmpty: () => false,
            toPNG: () => REAL_1X1_PNG_BYTES,
            toJPEG: () => REAL_1X1_PNG_BYTES,
          };
        },
      });
      const agentController = new BrowserController(agentWc as never, { envId: 'env-bg', tabId: 'tab-env-bg' });

      const win = Object.assign(new EventEmitter(), {
        visible: true,
        minimized: false,
        destroyed: false,
        isVisible() {
          return this.visible;
        },
        isMinimized() {
          return this.minimized;
        },
        isDestroyed() {
          return this.destroyed;
        },
      });
      const queue = new PreviewCaptureQueue({
        now: () => nowMs,
        setTimer: (fn, ms) => {
          const id = nextTimerId++;
          timers.push({ id, at: nowMs + ms, fn, cancelled: false });
          return id;
        },
        clearTimer: (handle) => {
          const t = timers.find((x) => x.id === handle);
          if (t) t.cancelled = true;
        },
        captureOne: async (task) => {
          captureCalls += 1;
          await agentWc.capturePage();
          return {
            envId: task.key.envId,
            space: task.key.spaceId,
            tabId: task.key.tabId,
            documentVersion: task.key.documentVersion,
            actualKey: task.key,
            dataUrl: `data:image/png;base64,${REAL_1X1_PNG_BASE64}`,
            capturedAt: nowMs,
            purpose: task.purpose,
          };
        },
      });
      queue.attachWindow(win as never);

      if (mode === 'hide') {
        win.visible = false;
        win.emit('hide');
      } else if (mode === 'minimize') {
        win.minimized = true;
        win.emit('minimize');
      } else if (mode === 'empty') {
        queue.setVisibleKeys([]);
      } else {
        queue.setVisibleKeys([makeKey('other-visible-card')]);
      }

      const targetTasks = [{ key: makeKey('env-bg'), purpose: 'agent-task' as const }];
      // 3 个 8s 刷新周期（共 24s >= 18s）
      for (let cycle = 0; cycle < 3; cycle += 1) {
        const res = await queue.captureBatch(mode === 'empty' ? [] : targetTasks, { mode: 'auto-poll' });
        for (const item of res) {
          assert.equal(item.dataUrl, undefined);
        }
        nowMs += 8_000;
      }

      if (mode === 'hide' || mode === 'minimize') {
        assert.equal(queue.surfaceVisible, false);
      }
      assert.equal(captureCalls, 0, `${mode} 场景持续 24s 自动抓图必须严格为 0`);
      assert.equal(uiCapturePageCalls, 0, `${mode} 场景持续 24s UI capturePage 必须严格为 0`);
      assert.equal(queue.stats().backoffEntries, 0);

      // 独立后台 Agent browser.screenshot 经真实 dispatchRpc -> BrowserController -> CDP Page.captureScreenshot 执行
      const dispatchDeps = {
        manager: {
          isDormant: () => false,
          controllerFor: (id: string) => {
            assert.equal(id, 'env-bg');
            return agentController;
          },
          withScreenshotContext: async <T>(id: string, space: EnvironmentSpace, fn: () => Promise<T>): Promise<T> => {
            assert.equal(id, 'env-bg');
            assert.equal(space, 'agent');
            screenshotContextCalls += 1;
            return fn();
          },
        },
        store: {},
        plugins: {},
        isPackaged: false,
        quit: () => {},
      } as unknown as DispatchDeps;

      const shot = (await dispatchRpc(dispatchDeps, 'browser.screenshot', {
        id: 'env-bg',
        encoding: 'base64',
      })) as {
        bytes: number;
        sha256: string;
        format: string;
        width?: number;
        height?: number;
        source: string;
        base64?: string;
      };
      assert.equal(screenshotContextCalls, 1);
      assert.equal(cdpScreenshotCalls, 1);
      assert.equal(shot.source, 'cdp');
      assert.equal(shot.format, 'png');
      assert.equal(shot.bytes, REAL_1X1_PNG_BYTES.byteLength);
      assert.equal(shot.width, 1);
      assert.equal(shot.height, 1);
      assert.equal(shot.base64, REAL_1X1_PNG_BASE64);
      assert.equal(shot.sha256, REAL_1X1_PNG_SHA256);
      // 再次硬断言后台截图期间 UI 自动抓图与 capturePage 依然严格为 0
      assert.equal(captureCalls, 0);
      assert.equal(uiCapturePageCalls, 0);
      queue.dispose();
    }
  });
});
