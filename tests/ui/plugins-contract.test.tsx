import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import * as React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { PLUGIN_UI } from '@/lib/plugin-ui';
import registerAccountsPlugin from '../../plugins/account-manager/app.js';
import { createAccountUiContext } from '../../plugins/account-manager/ui/shared.js';
import registerWhistlePlugin from '../../plugins/whistle/app.js';
import { createWhistleUiContext } from '../../plugins/whistle/ui/shared.js';
import { importRulesText } from '../../plugins/whistle/presets.mjs';

const ROOT = path.resolve(import.meta.dirname, '../..');
const ACCOUNT_UI_DIR = path.join(ROOT, 'plugins/account-manager/ui');
const WHISTLE_UI_DIR = path.join(ROOT, 'plugins/whistle/ui');

function listJsFiles(dir: string): string[] {
  return readdirSync(dir)
    .filter((name) => name.endsWith('.js'))
    .sort()
    .map((name) => path.join(dir, name));
}

function rel(absPath: string): string {
  return path.relative(ROOT, absPath);
}

function collectPluginUiFiles(): string[] {
  return [
    path.join(ROOT, 'plugins/account-manager/app.js'),
    ...listJsFiles(ACCOUNT_UI_DIR),
    path.join(ROOT, 'plugins/whistle/app.js'),
    ...listJsFiles(WHISTLE_UI_DIR),
  ];
}

function collectDefinedCssVars(): Set<string> {
  const tokensCss = readFileSync(path.join(ROOT, 'src/renderer/theme/theme-tokens.css'), 'utf8');
  const skinTs = readFileSync(path.join(ROOT, 'src/shared/skin.ts'), 'utf8');
  const allowed = new Set<string>();
  for (const m of tokensCss.matchAll(/(--[a-z0-9-]+)\s*:/g)) {
    if (m[1]) allowed.add(m[1]);
  }
  for (const m of skinTs.matchAll(/['"](--[a-z0-9-]+)['"]\s*:/g)) {
    if (m[1]) allowed.add(m[1]);
  }
  return allowed;
}

function collectDefinedColorUtilities(): Set<string> {
  const tokensCss = readFileSync(path.join(ROOT, 'src/renderer/theme/theme-tokens.css'), 'utf8');
  const tokens = new Set<string>();
  for (const m of tokensCss.matchAll(/--color-([a-z0-9-]+)\s*:/g)) {
    if (m[1]) tokens.add(m[1]);
  }
  return tokens;
}

const TAILWIND_BUILTIN_SUFFIXES = new Set([
  'transparent',
  'current',
  'black',
  'white',
  'inherit',
  'auto',
  'none',
  'left',
  'right',
  'center',
  'justify',
  'start',
  'end',
  'xs',
  'sm',
  'base',
  'lg',
  'xl',
  '2xl',
  '3xl',
  'nowrap',
  'wrap',
  'balance',
  'pretty',
  'ellipsis',
  'clip',
  '0',
  '2',
  '4',
  '8',
  'x',
  'y',
  't',
  'b',
  'l',
  'r',
  's',
  'e',
  'dashed',
  'solid',
  'dotted',
  'double',
  'hidden',
  'collapse',
  'separate',
  'opacity',
]);

interface SurfaceEntry {
  id: string;
  component: React.ComponentType<Record<string, unknown>>;
}

function createMockPluginApp(options: {
  rpcImpl: (method: string, params?: Record<string, unknown>) => Promise<unknown>;
  environments?: Array<Record<string, unknown>>;
  browserUrl?: string;
}) {
  const surfaces = {
    railPage: new Map<string, SurfaceEntry>(),
    inspectorTab: new Map<string, SurfaceEntry>(),
    popover: new Map<string, SurfaceEntry>(),
    statusBadge: new Map<string, SurfaceEntry>(),
    settingsSection: new Map<string, SurfaceEntry>(),
  };
  const rpcCall = vi.fn(options.rpcImpl);
  const notify = vi.fn();
  const app = {
    h: React.createElement,
    React,
    ui: PLUGIN_UI,
    rpc: { call: rpcCall },
    host: {
      environment: {
        list: vi.fn(async () => options.environments ?? []),
      },
      browser: {
        info: vi.fn(async () => ({ url: options.browserUrl ?? '' })),
      },
    },
    shell: {
      notify,
      openTab: vi.fn(async () => {}),
      highlight: vi.fn(async () => {}),
      openForm: vi.fn(async () => null),
    },
    useSignal: vi.fn(),
    surfaces: {
      railPage: (spec: SurfaceEntry) => surfaces.railPage.set(spec.id, spec),
      inspectorTab: (spec: SurfaceEntry) => surfaces.inspectorTab.set(spec.id, spec),
      popover: (spec: SurfaceEntry) => surfaces.popover.set(spec.id, spec),
      statusBadge: (spec: SurfaceEntry) => surfaces.statusBadge.set(spec.id, spec),
      settingsSection: (spec: SurfaceEntry) => surfaces.settingsSection.set(spec.id, spec),
      commandBarAction: vi.fn(),
    },
  };
  return { app, surfaces, rpcCall, notify };
}

describe('内置插件纯 ESM 静态契约门禁', () => {
  it('全部 ui/*.js 零跨包/反向 src import、零裸包/CSS import、相对导入均带 .js 扩展名', () => {
    const files = collectPluginUiFiles();
    expect(files.length).toBeGreaterThanOrEqual(12);

    for (const file of files) {
      const code = readFileSync(file, 'utf8');
      const imports = [...code.matchAll(/^\s*import\s+(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/gm)];
      for (const match of imports) {
        const spec = match[1]!;
        expect(spec.startsWith('./'), `${rel(file)} 禁止非同目录相对导入: ${spec}`).toBe(true);
        expect(spec.endsWith('.js'), `${rel(file)} 相对导入必须带 .js 扩展名: ${spec}`).toBe(true);
        expect(spec.includes('src/'), `${rel(file)} 禁止反向导入 src/: ${spec}`).toBe(false);
        expect(spec.includes('whistle') && file.includes('account-manager'), `${rel(file)} 禁止跨插件导入`).toBe(false);
        expect(spec.includes('account-manager') && file.includes('whistle'), `${rel(file)} 禁止跨插件导入`).toBe(false);
      }
      expect(code, `${rel(file)} 禁止动态 import 跨出本包`).not.toMatch(/import\(\s*['"](\.\.\/|@\/|@shared\/)/);
    }
  });

  it('禁止 innerHTML / outerHTML / dangerouslySetInnerHTML 与未定义悬空样式类（如 destructive-foreground）', () => {
    const colorUtilities = collectDefinedColorUtilities();
    for (const file of collectPluginUiFiles()) {
      const code = readFileSync(file, 'utf8');
      expect(code, `${rel(file)} 禁止 innerHTML`).not.toMatch(/\binnerHTML\b|\bouterHTML\b|dangerouslySetInnerHTML/);
      expect(code, `${rel(file)} 禁止未定义的 destructive-foreground`).not.toContain('destructive-foreground');

      for (const m of code.matchAll(/\b(?:bg|text|border)-([a-z][a-z0-9-]*)(?:\/[0-9]+)?\b/g)) {
        const token = m[1]!;
        if (TAILWIND_BUILTIN_SUFFIXES.has(token) || /^(?:x|y|t|b|l|r|s|e)-[0-9]+$/.test(token)) continue;
        expect(colorUtilities.has(token), `${rel(file)} 使用了未定义的语义色类: ${m[0]}`).toBe(true);
      }
    }
  });

  it('两款插件引用的全部 var(--*) 自定义 CSS 变量均在 theme-tokens.css / skin.ts 白名单内', () => {
    const allowedVars = collectDefinedCssVars();
    for (const file of collectPluginUiFiles()) {
      const code = readFileSync(file, 'utf8');
      for (const m of code.matchAll(/var\(\s*(--[a-z0-9-]+)/g)) {
        const cssVar = m[1]!;
        expect(allowedVars.has(cssVar), `${rel(file)} 引用了白名单外的 CSS 变量: ${cssVar}`).toBe(true);
      }
    }
  });

  it('账号管理 popover.js / dialogs-page.js / inspector.js 均包含常驻明文警示渲染（AGENTS.md #8 / D-04）', () => {
    const popoverCode = readFileSync(path.join(ACCOUNT_UI_DIR, 'popover.js'), 'utf8');
    const dialogsCode = readFileSync(path.join(ACCOUNT_UI_DIR, 'dialogs-page.js'), 'utf8');
    const inspectorCode = readFileSync(path.join(ACCOUNT_UI_DIR, 'inspector.js'), 'utf8');

    expect(dialogsCode).toMatch(/h\(\s*PlaintextWarning\b/);
    expect(inspectorCode).toMatch(/h\(\s*PlaintextWarning\b/);
    // popover.js 内 QuickCreateInPopover 与 QuickAutofillPopover 两个视图都必须渲染 PlaintextWarning
    const popoverMatches = [...popoverCode.matchAll(/h\(\s*PlaintextWarning\b/g)];
    expect(popoverMatches.length).toBeGreaterThanOrEqual(2);
  });

  it('base-ui 白屏防线：凡使用 DropdownMenuLabel / SelectLabel 均须处于对应 *Group 内', () => {
    for (const file of collectPluginUiFiles()) {
      const code = readFileSync(file, 'utf8');
      if (/\bDropdownMenuLabel\b/.test(code)) {
        expect(code, `${rel(file)} 使用 DropdownMenuLabel 必须配合 DropdownMenuGroup`).toMatch(/\bDropdownMenuGroup\b/);
        expect(code, `${rel(file)} DropdownMenuLabel 必须嵌套在 DropdownMenuGroup 内`).toMatch(
          /DropdownMenuGroup[\s\S]*DropdownMenuLabel/,
        );
      }
      if (/\bSelectLabel\b/.test(code)) {
        expect(code, `${rel(file)} 使用 SelectLabel 必须配合 SelectGroup`).toMatch(/\bSelectGroup\b/);
        expect(code, `${rel(file)} SelectLabel 必须嵌套在 SelectGroup 内`).toMatch(/SelectGroup[\s\S]*SelectLabel/);
      }
    }
  });

  it('巨型单函数已按目标拆解且拆分文件均控制在 ≤750 行，消除 UTC 切片与硬截断', () => {
    const splitLimits: Array<[string, number]> = [
      ['plugins/account-manager/ui/detail-editor.js', 30],
      ['plugins/account-manager/ui/account-detail.js', 750],
      ['plugins/account-manager/ui/account-editor.js', 750],
      ['plugins/account-manager/ui/account-editor-extra.js', 750],
      ['plugins/whistle/ui/rules-values-presets.js', 30],
      ['plugins/whistle/ui/tab-rules.js', 750],
      ['plugins/whistle/ui/rule-diagnostics.js', 750],
      ['plugins/whistle/ui/tab-values.js', 750],
      ['plugins/whistle/ui/tab-presets.js', 750],
    ];
    for (const [relPath, maxLines] of splitLimits) {
      const lineCount = readFileSync(path.join(ROOT, relPath), 'utf8').split('\n').length;
      expect(lineCount, `${relPath} 行数 (${lineCount}) 超出上限 ${maxLines}`).toBeLessThanOrEqual(maxLines);
    }

    const dialogsCode = readFileSync(path.join(ACCOUNT_UI_DIR, 'dialogs-page.js'), 'utf8');
    const inspectorCode = readFileSync(path.join(ACCOUNT_UI_DIR, 'inspector.js'), 'utf8');
    const presetsCode = readFileSync(path.join(ROOT, 'plugins/whistle/presets.mjs'), 'utf8');
    const whistlePopoverCode = readFileSync(path.join(WHISTLE_UI_DIR, 'popover.js'), 'utf8');

    expect(dialogsCode).not.toContain('toISOString().slice(0, 10)');
    expect(presetsCode).not.toContain('toISOString().slice(0, 10)');
    expect(inspectorCode).not.toContain('.slice(0, 10)');
    expect(whistlePopoverCode).toContain('loopbackPortOf');
  });
});

describe('内置插件共享原语与深修行为回归', () => {
  it('两款插件各自实现 createDirtyGuard / formatLocalDate / formatLocalTime / isImeEvent', () => {
    const { app: accApp } = createMockPluginApp({ rpcImpl: async () => ({}) });
    const { app: whApp } = createMockPluginApp({ rpcImpl: async () => ({}) });
    const accCtx = createAccountUiContext(accApp);
    const whCtx = createWhistleUiContext(whApp);
    const accFallbackCtx = createAccountUiContext({ ...accApp, ui: { ...PLUGIN_UI, isImeEvent: undefined } });
    const whFallbackCtx = createWhistleUiContext({ ...whApp, ui: { ...PLUGIN_UI, isImeEvent: undefined } });

    const sample = new Date(2026, 4, 9, 8, 5, 3);
    for (const ctx of [accCtx, whCtx, accFallbackCtx, whFallbackCtx]) {
      expect(ctx.formatLocalDate(sample)).toBe('2026-05-09');
      expect(ctx.formatLocalTime(sample)).toBe('08:05:03');
      expect(ctx.isImeEvent({ nativeEvent: { isComposing: true }, key: 'Enter' })).toBe(true);
      expect(ctx.isImeEvent({ keyCode: 229, key: 'Enter' })).toBe(true);
      expect(ctx.isImeEvent({ key: 'Process' })).toBe(true);
      expect(ctx.isImeEvent({ key: 'Enter' })).toBe(false);

      const guard = ctx.createDirtyGuard('有未保存修改');
      let ran = 0;
      expect(guard.run(() => (ran += 1))).toBe(true);
      expect(ran).toBe(1);

      guard.setDirty(true);
      expect(guard.run(() => (ran += 1))).toBe(false);
      expect(ran).toBe(1);
      expect(guard.getPending()?.message).toBe('有未保存修改');

      guard.cancel();
      expect(guard.getPending()).toBeNull();
      expect(guard.isDirty()).toBe(true);

      expect(guard.run(() => (ran += 1))).toBe(false);
      guard.confirm();
      expect(ran).toBe(2);
      expect(guard.isDirty()).toBe(false);
    }

    // presets.mjs 默认规则名使用本地日期
    const now = new Date();
    const expectedLocal = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    const imported = importRulesText('127.0.0.1 example.com');
    expect(imported.draft.name).toBe(`导入的规则 ${expectedLocal}`);
  });

  it('账号管理 D-04 + E-12 + D-08 + 错误重试行为实测', async () => {
    const accounts15 = Array.from({ length: 15 }, (_, i) => ({
      id: i + 1,
      name: `站点账号-${i + 1}`,
      url: `https://site-${i + 1}.example.com/login`,
      username: `user${i + 1}@example.com`,
      hasPassword: true,
      hasTotp: false,
      extraFieldKeys: [],
      tags: '',
      note: '',
      envIds: [],
      selectors: {},
      urls: [],
      allowedHosts: [],
      displayAliases: [],
      appHints: [],
      manualVerificationHint: '',
      pinned: false,
      useCount: 0,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    }));

    // 1. D-04: QuickAutofillPopover 顶部常驻明文警示条 + 失败重试
    let failFirst = true;
    const popEnv = createMockPluginApp({
      rpcImpl: async (method) => {
        if (method === 'match') {
          if (failFirst) {
            failFirst = false;
            throw new Error('模拟匹配读取失败');
          }
          return { matches: [] };
        }
        return {};
      },
    });
    registerAccountsPlugin(popEnv.app);
    const QuickAutofillPopover = popEnv.surfaces.popover.get('quick-autofill')!.component;
    const { container, unmount } = render(
      React.createElement(QuickAutofillPopover, { environmentId: 'env-1', url: 'https://example.com' }),
    );
    expect(container.querySelector('[data-slot="account-plaintext-warning"]')).toBeTruthy();
    await waitFor(() => expect(screen.getByText(/模拟匹配读取失败/)).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    await waitFor(() => expect(screen.getByText('当前站点暂无匹配账号')).toBeTruthy());
    unmount();

    // 2. E-12: AccountsPage 空态仅存在 1 个「新建账号」按钮，无 3× 重复
    const emptyEnv = createMockPluginApp({
      rpcImpl: async (method) => (method === 'list' ? { accounts: [] } : {}),
    });
    registerAccountsPlugin(emptyEnv.app);
    const AccountsPage = emptyEnv.surfaces.railPage.get('accounts')!.component;
    const pageView = render(React.createElement(AccountsPage, { environmentId: 'env-1' }));
    await waitFor(() => expect(screen.getByText('还没有保存任何账号')).toBeTruthy());
    expect(screen.getAllByRole('button', { name: /新建账号/ }).length).toBe(1);
    expect(pageView.container.querySelector('[data-slot="account-plaintext-warning"]')).toBeTruthy();
    pageView.unmount();

    // 3. D-08: AccountsInspectorTab 展开全部后渲染全部 15 条，不再被 .slice(0, 10) 截断
    const inspEnv = createMockPluginApp({
      rpcImpl: async (method) => {
        if (method === 'match') return { matches: [] };
        if (method === 'list') return { accounts: accounts15 };
        return {};
      },
    });
    registerAccountsPlugin(inspEnv.app);
    const AccountsInspectorTab = inspEnv.surfaces.inspectorTab.get('site-accounts')!.component;
    const inspView = render(
      React.createElement(AccountsInspectorTab, { environmentId: 'env-1', url: 'https://other.example.com' }),
    );
    await waitFor(() => expect(screen.getByRole('button', { name: '显示全部 (15)' })).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: '显示全部 (15)' }));
    await waitFor(() => expect(screen.getByText('站点账号-15')).toBeTruthy());
    inspView.unmount();
  });

  it('Whistle 多环境绑定识别、D-06 重放留空 Body、清空调试二次确认与 PresetsTab 错误提示实测', async () => {
    const instance = {
      storage: 'dev-proxy',
      port: 8899,
      alive: true,
      environmentId: 'env-1',
      version: '2.10.15',
      rules: [{ name: 'warren-mock', selected: true, data: 'https://a.test resBody://{m.json}' }],
    };
    const environments = [
      { id: 'env-1', name: '环境一', proxy: 'http://127.0.0.1:8899', status: 'running' },
      { id: 'env-2', name: '环境二', proxy: 'http://127.0.0.1:8899', status: 'running' },
    ];
    const trafficEntry = {
      entryId: 'req-1',
      method: 'POST',
      url: 'https://api.example.com/v1/order',
      status: 200,
      requestHeaders: { 'content-type': 'application/json' },
      requestBody: '{"amount":100}',
      responseHeaders: { 'content-type': 'application/json' },
      responseBody: '{"ok":true}',
      timings: { total: 42 },
      matchedRules: [],
    };

    const replayPayloads: Array<Record<string, unknown>> = [];
    const clearIntentsPayloads: Array<Record<string, unknown>> = [];
    let clearIntentsCalls = 0;

    const whEnv = createMockPluginApp({
      rpcImpl: async (method, params) => {
        if (method === 'list') return { instances: [instance], stale: [], environments, w2: 'w2' };
        if (method === 'agentStatus') return { https: true, rules: { disabled: false } };
        if (method === 'rules') return { rules: instance.rules };
        if (method === 'presetList') throw new Error('预设仓库读取异常');
        if (method === 'profileGet') return { profile: null };
        if (method === 'clearIntents') {
          clearIntentsCalls += 1;
          clearIntentsPayloads.push(params ?? {});
          return { ok: true };
        }
        if (method === 'traffic') return { entries: [trafficEntry] };
        if (method === 'replay') {
          replayPayloads.push(params ?? {});
          return { original: { status: 200 }, replayed: { status: 200 }, diff: { changed: false } };
        }
        return {};
      },
    });
    registerWhistlePlugin(whEnv.app);

    // 1. 多环境绑定：env-2 并非 instance.environmentId，但 proxy 指向 127.0.0.1:8899，popover 必须识别已绑定
    const ProxyStatusBadge = whEnv.surfaces.statusBadge.get('proxy-badge')!.component;
    const badgeView = render(React.createElement(ProxyStatusBadge, { environmentId: 'env-2' }));
    await waitFor(() => expect(screen.getByText(':8899')).toBeTruthy());
    badgeView.unmount();

    // 2. QuickProxyPopover 识别 env-2 绑定，且清空临时调试规则必须先弹二次确认
    const QuickProxyPopover = whEnv.surfaces.popover.get('quick-proxy')!.component;
    const popView = render(React.createElement(QuickProxyPopover, { environmentId: 'env-2' }));
    await waitFor(() => expect(screen.getByRole('button', { name: /一键清空所有临时调试规则/ })).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: /一键清空所有临时调试规则/ }));
    expect(clearIntentsCalls).toBe(0);
    await waitFor(() => expect(screen.getByText('清空所有临时调试规则？')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: '确认清空' }));
    await waitFor(() => expect(clearIntentsCalls).toBe(1));
    expect(clearIntentsPayloads[0]?.removeValues).toBe(false);
    popView.unmount();

    // 3. ProxyPage: PresetsTab 显式展示错误与重试；TrafficTab 留空 Body 重放时不传 body（D-06）
    const ProxyPage = whEnv.surfaces.railPage.get('proxy')!.component;
    const pageView = render(React.createElement(ProxyPage, {}));
    await waitFor(() => expect(screen.getByText('Presets 预设')).toBeTruthy());
    fireEvent.click(screen.getByText('Presets 预设'));
    await waitFor(() => expect(screen.getByText(/预设仓库读取异常/)).toBeTruthy());
    expect(screen.getByRole('button', { name: '重试' })).toBeTruthy();

    fireEvent.click(screen.getByText('Traffic 实时抓包'));
    await waitFor(() => expect(screen.getByText('编辑并重放（带 Diff）')).toBeTruthy());
    fireEvent.click(screen.getByText('编辑并重放（带 Diff）'));
    const bodyInput = await screen.findByPlaceholderText('留空沿用原请求体');
    fireEvent.change(bodyInput, { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: /执行重放并对比/ }));
    await waitFor(() => expect(replayPayloads.length).toBe(1));
    expect('body' in replayPayloads[0]!).toBe(false);
    pageView.unmount();
  });

  it('D-02/D-03 脏草稿拦截 + 扩展字段重命名守卫与 reveal 失败重试 + IME 拦截实测', async () => {
    const accounts = [
      {
        id: 1,
        name: '账号甲',
        url: 'https://alpha.example.com/login',
        username: 'alpha@example.com',
        hasPassword: true,
        hasTotp: false,
        extraFieldKeys: ['tenant'],
        tags: '',
        note: '',
        envIds: [],
        selectors: {},
        urls: [],
        allowedHosts: [],
        displayAliases: [],
        appHints: [],
        manualVerificationHint: '',
        pinned: false,
        useCount: 0,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
      {
        id: 2,
        name: '账号乙',
        url: 'https://beta.example.com/login',
        username: 'beta@example.com',
        hasPassword: false,
        hasTotp: false,
        extraFieldKeys: [],
        tags: '',
        note: '',
        envIds: [],
        selectors: {},
        urls: [],
        allowedHosts: [],
        displayAliases: [],
        appHints: [],
        manualVerificationHint: '',
        pinned: false,
        useCount: 0,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    ];

    let failTenantReveal = true;
    const savedPayloads: Array<Record<string, unknown>> = [];
    const accEnv = createMockPluginApp({
      rpcImpl: async (method, params) => {
        if (method === 'list') return { accounts };
        if (method === 'match') return { matches: [{ account: accounts[0], score: 100, reasons: ['exact-origin'] }] };
        if (method === 'reveal') {
          if (params?.field === 'password') return { value: '[REDACTED]' };
          if (params?.field === 'extra:tenant') {
            if (failTenantReveal) {
              failTenantReveal = false;
              throw new Error('模拟扩展字段读取超时');
            }
            return { value: 'acme-tenant' };
          }
        }
        if (method === 'update') {
          savedPayloads.push(params ?? {});
          return { id: 1 };
        }
        if (method === 'autoFill') return { filled: ['username'] };
        return {};
      },
    });
    registerAccountsPlugin(accEnv.app);

    // 1. IME 合成期 Enter 不得误触发一键填充
    const QuickAutofillPopover = accEnv.surfaces.popover.get('quick-autofill')!.component;
    const popView = render(
      React.createElement(QuickAutofillPopover, { environmentId: 'env-1', url: 'https://alpha.example.com/login' }),
    );
    await waitFor(() => expect(screen.getByText('账号甲')).toBeTruthy());
    const searchInput = screen.getByPlaceholderText('搜索站点、账号、标签…');
    fireEvent.keyDown(searchInput, { key: 'Enter', keyCode: 229 });
    expect(accEnv.rpcCall).not.toHaveBeenCalledWith('autoFill', expect.anything());
    popView.unmount();

    // 2. AccountsPage 编辑脏草稿切账号拦截 + 扩展字段重命名安全守卫与重试恢复
    const AccountsPage = accEnv.surfaces.railPage.get('accounts')!.component;
    const pageView = render(React.createElement(AccountsPage, { environmentId: 'env-1' }));
    await waitFor(() => expect(screen.getByRole('button', { name: '编辑' })).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: '编辑' }));

    // 展开高级区确认扩展字段读取失败报错显示，重命名 key 但未加载值时保存必须被拦截
    fireEvent.click(screen.getByText('高级匹配规则、选择器模板与扩展字段'));
    await waitFor(() => expect(screen.getByText(/模拟扩展字段读取超时/)).toBeTruthy());
    const keyInput = screen.getByDisplayValue('tenant');
    fireEvent.change(keyInput, { target: { value: 'orgId' } });
    fireEvent.click(screen.getByRole('button', { name: /保存修改/ }));
    expect(savedPayloads.length).toBe(0);

    // 脏草稿状态下切换账号乙，必须弹「放弃未保存的修改？」拦截框
    fireEvent.click(screen.getByText('账号乙'));
    await waitFor(() => expect(screen.getByText('放弃未保存的修改？')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: '继续编辑' }));
    expect(screen.getByDisplayValue('orgId')).toBeTruthy();

    // 重试读取扩展字段后，重命名后的 orgId 带原值 acme-tenant 正常保存
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    await waitFor(() => expect(screen.getByDisplayValue('acme-tenant')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: /保存修改/ }));
    await waitFor(() => expect(savedPayloads.length).toBe(1));
    expect(savedPayloads[0]!.extraFields).toEqual({ orgId: 'acme-tenant' });
    pageView.unmount();

    // 3. Whistle ProxyPage RulesTab 脏草稿切标签拦截（D-02/D-03）
    const whInst = {
      storage: 'dev-proxy',
      port: 8899,
      alive: true,
      environmentId: 'env-1',
      version: '2.10.15',
      rules: [{ name: 'main', selected: true, data: 'https://a.test 127.0.0.1:3000' }],
    };
    const whEnv = createMockPluginApp({
      rpcImpl: async (method) => {
        if (method === 'list') return { instances: [whInst], stale: [], environments: [], w2: 'w2' };
        if (method === 'agentStatus') return { https: true, rules: { disabled: false } };
        if (method === 'rules') return { rules: whInst.rules };
        if (method === 'valueList') return { values: [] };
        return {};
      },
    });
    registerWhistlePlugin(whEnv.app);
    const ProxyPage = whEnv.surfaces.railPage.get('proxy')!.component;
    const whPageView = render(React.createElement(ProxyPage, {}));
    const editor = await screen.findByLabelText('编辑规则组 main');
    fireEvent.change(editor, { target: { value: 'https://a.test 127.0.0.1:4000' } });
    fireEvent.click(screen.getByText('Values 数据'));
    await waitFor(() => expect(screen.getByText('放弃未保存的修改？')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: '继续编辑' }));
    expect((screen.getByLabelText('编辑规则组 main') as HTMLTextAreaElement).value).toBe(
      'https://a.test 127.0.0.1:4000',
    );
    whPageView.unmount();
  });

  it('W2A UI: originOf() 完整来源 + 跨源子帧/sandbox 阻断 + domainRestriction 三态徽章 + 30s 持久敏感剪贴板清零', async () => {
    const { app: accApp } = createMockPluginApp({ rpcImpl: async () => ({}) });
    const accCtx = createAccountUiContext(accApp);

    // 1. originOf() 保留完整 scheme://host[:port]（含 http://、非标端口与 FQDN 单尾点归一化）
    expect(accCtx.originOf('http://demo.test/login')).toBe('http://demo.test');
    expect(accCtx.originOf('http://127.0.0.1:18902/auth')).toBe('http://127.0.0.1:18902');
    expect(accCtx.originOf('https://app.example.com:8443/path')).toBe('https://app.example.com:8443');
    expect(accCtx.originOf('https://alice.github.io./')).toBe('https://alice.github.io');
    expect(accCtx.originOf('not-a-url')).toBe('');

    // 2. 跨源子帧/sandbox 分类
    expect(
      accCtx.classifyCrossOriginError(
        Object.assign(new Error('sandbox iframe 禁止填密'), { code: 'SANDBOX_FRAME_DENIED' }),
      ),
    ).toMatchObject({
      kind: 'sandbox',
      canOverride: false,
    });
    expect(
      accCtx.classifyCrossOriginError(
        new Error('跨源子帧凭据填充被拒绝（顶层 http://127.0.0.1:18901，子帧 http://127.0.0.1:18902）'),
      ),
    ).toMatchObject({
      kind: 'frame',
      canOverride: true,
      topOrigin: 'http://127.0.0.1:18901',
      frameOrigin: 'http://127.0.0.1:18902',
    });

    // 3. 持久敏感剪贴板清零：跨组件卸载仍执行，且用户复制新文本时绝不误清
    let clipValue = '';
    const mockClipboard = {
      writeText: vi.fn(async (v: string) => {
        clipValue = v;
      }),
      readText: vi.fn(async () => clipValue),
    };
    await accCtx.copyText('[REDACTED]-pw-1', '密码', {
      sensitive: true,
      clearAfterMs: 40,
      clipboard: mockClipboard,
    });
    expect(clipValue).toBe('[REDACTED]-pw-1');
    await new Promise((r) => setTimeout(r, 90));
    expect(clipValue).toBe('');

    await accCtx.copyText('[REDACTED]-pw-2', '密码', {
      sensitive: true,
      clearAfterMs: 60,
      clipboard: mockClipboard,
    });
    expect(clipValue).toBe('[REDACTED]-pw-2');
    // 模拟用户在自动清零前复制了别的新内容
    clipValue = 'user-new-content';
    await new Promise((r) => setTimeout(r, 110));
    expect(clipValue).toBe('user-new-content');

    // 4. domainRestriction 三态徽章（restricted / unrestricted / invalid）+ inspector 跨源子帧/sandbox 展示
    const threeStateAccounts = [
      {
        id: 1,
        name: '受限账号',
        url: 'https://demo.test/login',
        username: 'r@demo.test',
        hasPassword: true,
        hasTotp: false,
        extraFieldKeys: [],
        tags: '',
        note: '',
        envIds: [],
        selectors: {},
        urls: [],
        allowedHosts: [],
        displayAliases: [],
        appHints: [],
        manualVerificationHint: '',
        domainRestriction: 'restricted',
        pinned: false,
        useCount: 0,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
      {
        id: 2,
        name: '未限域账号',
        url: '',
        username: 'u@demo.test',
        hasPassword: true,
        hasTotp: false,
        extraFieldKeys: [],
        tags: '',
        note: '',
        envIds: [],
        selectors: {},
        urls: [],
        allowedHosts: [],
        displayAliases: [],
        appHints: [],
        manualVerificationHint: '',
        domainRestriction: 'unrestricted',
        pinned: false,
        useCount: 0,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
      {
        id: 3,
        name: '异常域名账号',
        url: '',
        username: 'i@demo.test',
        hasPassword: true,
        hasTotp: false,
        extraFieldKeys: [],
        tags: '',
        note: '',
        envIds: [],
        selectors: {},
        urls: [],
        allowedHosts: [],
        displayAliases: [],
        appHints: [],
        manualVerificationHint: '',
        domainRestriction: 'invalid',
        pinned: false,
        useCount: 0,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    ];
    const popEnv = createMockPluginApp({
      rpcImpl: async (method) => {
        if (method === 'match') {
          return {
            matches: threeStateAccounts.map((account) => ({ account, score: 80, reasons: ['exact-origin'] })),
          };
        }
        return {};
      },
    });
    registerAccountsPlugin(popEnv.app);
    const QuickAutofillPopover = popEnv.surfaces.popover.get('quick-autofill')!.component;
    const popView = render(
      React.createElement(QuickAutofillPopover, {
        environmentId: 'env-1',
        url: 'http://127.0.0.1:18901/login',
      }),
    );
    await waitFor(() => expect(screen.getByText('http://127.0.0.1:18901')).toBeTruthy());
    expect(screen.getByText('HTTP')).toBeTruthy();
    expect(screen.getByText('已绑定域名')).toBeTruthy();
    expect(screen.getByText('未限域·需审批')).toBeTruthy();
    expect(screen.getByText('域名配置异常')).toBeTruthy();
    popView.unmount();

    // 5. Inspector 展示跨源 frameOrigin 与 sandbox iframe 禁用填充
    const inspEnv = createMockPluginApp({
      rpcImpl: async (method) => {
        if (method === 'match')
          return { matches: [{ account: threeStateAccounts[0], score: 100, reasons: ['exact-origin'] }] };
        if (method === 'list') return { accounts: threeStateAccounts };
        if (method === 'detectFields') {
          return {
            url: 'http://127.0.0.1:18901/login',
            host: '127.0.0.1',
            step: 'single',
            hasCaptcha: false,
            hasOtp: false,
            fields: {
              password: {
                kind: 'password',
                selector: '#p',
                target: '#p',
                confidence: 0.9,
                inCrossOriginFrame: true,
                frameOrigin: 'http://127.0.0.1:18902',
                isSandboxed: true,
              },
            },
          };
        }
        return {};
      },
    });
    registerAccountsPlugin(inspEnv.app);
    const AccountsInspectorTab = inspEnv.surfaces.inspectorTab.get('site-accounts')!.component;
    const inspView = render(
      React.createElement(AccountsInspectorTab, {
        environmentId: 'env-1',
        url: 'http://127.0.0.1:18901/login',
      }),
    );
    await waitFor(() => expect(screen.getByRole('button', { name: '探测登录框' })).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: '探测登录框' }));
    await waitFor(() => expect(screen.getByText('sandbox iframe 禁止填充凭据')).toBeTruthy());
    expect((screen.getByRole('button', { name: '一键填充' }) as HTMLButtonElement).disabled).toBe(true);
    inspView.unmount();
  });
});
