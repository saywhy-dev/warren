import { createRef } from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EnvIdentityAvatar } from '@/components/identity-glyphs';
import { TooltipProvider } from '@/components/ui/tooltip';
import { EnvironmentAddressBar } from '@/features/environments/environment-address-bar';
import { EnvironmentFleetWall } from '@/features/environments/environment-fleet-wall';
import { EnvironmentInspector } from '@/features/environments/environment-inspector';
import { EnvironmentStage } from '@/features/environments/environment-stage';
import { SplitStagePane } from '@/features/environments/split-stage-pane';
import { envIdentityInitial, getEnvIdentity } from '@/lib/env-identity';
import { formatLocalTime } from '@/lib/format';
import { setInspectorDock, setInspectorOpen, setInspectorTab } from '@/state/navigation-store';
import type { BrowserShortcut, ConsoleEntry, Environment } from '@shared/types';
import { installMockEnvApi } from './setup';

const LONG_CJK_ENV_NAME = '跨境电商北美站主账号自动化运营工作台隔离环境零零一号超长名称测试边界验证四十字符';
const LONG_SPACELESS_HOST =
  'very-long-unbroken-subdomain-segment-alpha-beta-gamma-delta-epsilon-zeta-eta-theta.enterprise-internal.example.com';

function makeEnv(id: string, overrides: Partial<Environment> = {}): Environment {
  const now = '2026-12-25T01:02:03.000Z';
  return {
    id,
    name: id,
    storagePath: `/tmp/warren-${id}`,
    createdBy: 'human',
    status: 'running',
    headed: true,
    order: 0,
    createdAt: now,
    updatedAt: now,
    owner: 'none',
    activeSpaceId: 'person',
    spaces: [
      {
        id: 'person',
        label: '我的',
        owner: 'human',
        activeTabId: `${id}-p1`,
        tabs: [
          {
            id: `${id}-p1`,
            space: 'person',
            url: `https://${LONG_SPACELESS_HOST}/workspace/${id}`,
            title: LONG_CJK_ENV_NAME,
            loading: false,
            audible: false,
            muted: false,
            createdAt: now,
          },
        ],
      },
      {
        id: 'agent',
        label: 'Agent',
        owner: 'none',
        activeTabId: `${id}-a1`,
        tabs: [
          {
            id: `${id}-a1`,
            space: 'agent',
            url: `https://${LONG_SPACELESS_HOST}/agent/${id}`,
            title: 'Agent',
            loading: false,
            audible: false,
            muted: false,
            createdAt: now,
          },
        ],
      },
    ],
    ...overrides,
  };
}

describe('极端数据自动化防线（Worst-case Data）', () => {
  beforeEach(() => {
    setInspectorOpen(false);
    setInspectorDock('bottom');
    setInspectorTab('events');
  });

  afterEach(() => {
    setInspectorOpen(false);
    setInspectorDock('bottom');
    setInspectorTab('events');
    vi.restoreAllMocks();
  });

  it('a) 40 字超长中文环境名与超长英文无空格主机名不撑破布局（具备 truncate 与 min-w-0）', () => {
    expect(LONG_CJK_ENV_NAME.length).toBeGreaterThanOrEqual(40);
    const extremeEnv = makeEnv('extreme-long', {
      name: LONG_CJK_ENV_NAME,
      proxy: `http://${LONG_SPACELESS_HOST}:18080`,
      currentUrl: `https://${LONG_SPACELESS_HOST}/very/deep/path/without/any/spaces/segment0123456789`,
      title: LONG_CJK_ENV_NAME,
    });

    render(
      <TooltipProvider>
        <EnvironmentFleetWall
          environments={[extremeEnv]}
          selected={extremeEnv.id}
          onOpenEnvironment={vi.fn()}
          onStart={vi.fn()}
          onHibernate={vi.fn()}
          onTakeover={vi.fn()}
          onRelease={vi.fn()}
          onClose={vi.fn()}
        />
        <SplitStagePane
          current={extremeEnv}
          onStart={vi.fn()}
          onTabCreate={vi.fn()}
          onTakeover={vi.fn()}
          onRelease={vi.fn()}
        />
        <EnvironmentAddressBar
          envId={extremeEnv.id}
          proxy={extremeEnv.proxy}
          spaceId="person"
          url={extremeEnv.currentUrl!}
          loading={false}
          editable
          running
          canGoBack={false}
          canGoForward={false}
          inspectorOpen={false}
          devToolsOpen={false}
          devToolsDock="right"
          zoomFactor={1}
          viewportPreset="auto"
          hasActiveDownload={false}
          pluginPopovers={[]}
          pluginStatusBadges={[]}
          pluginInspectorTabs={[]}
          pluginRailPages={[]}
          onToggleInspector={vi.fn()}
          onToggleDevTools={vi.fn()}
          onChangeDevToolsDock={vi.fn()}
          onResetZoom={vi.fn()}
          onOpenFind={vi.fn()}
          onNavigate={vi.fn()}
        />
      </TooltipProvider>,
    );

    const card = document.querySelector<HTMLElement>('[data-slot="fleet-card"]')!;
    const cardName = document.querySelector<HTMLElement>('[data-slot="fleet-card-name"]')!;
    const cardProxy = document.querySelector<HTMLElement>('[data-slot="fleet-card-proxy"]')!;
    const cardUrl = document.querySelector<HTMLElement>('[data-slot="fleet-card-url"]')!;
    expect(card.className).toContain('min-w-0');
    expect(card.className).toContain('overflow-hidden');
    expect(cardName.className).toContain('truncate');
    expect(cardName.className).toContain('min-w-0');
    expect(cardName.textContent).toBe(LONG_CJK_ENV_NAME);
    expect(cardProxy.className).toContain('truncate');
    expect(cardProxy.className).toContain('min-w-0');
    expect(cardUrl.className).toContain('truncate');
    expect(cardUrl.className).toContain('min-w-0');

    const splitPersonUrl = document.querySelector<HTMLElement>('[data-slot="split-pane-person-url"]')!;
    expect(splitPersonUrl.className).toContain('truncate');
    expect(splitPersonUrl.className).toContain('min-w-0');
    expect(splitPersonUrl.textContent).toContain(LONG_SPACELESS_HOST);

    const addressEgress = document.querySelector<HTMLElement>('[data-slot="address-egress-label"]')!;
    expect(addressEgress.className).toContain('truncate');
    expect(addressEgress.className).toContain('min-w-0');
    expect(addressEgress.textContent).toContain(LONG_SPACELESS_HOST);
  });

  it('b) 含明文凭据的超长代理与页面 URL（单用户名 token 与 user:pass@）在巡检墙/分屏头/地址栏全脱敏且不溢出', () => {
    const tokenProxy = `http://ghp_super_secret_single_token_987654321@${LONG_SPACELESS_HOST}:8080`;
    const userPassProxy = `socks5://alice_ops:hunter2_plaintext_pw_999@${LONG_SPACELESS_HOST}:1080`;
    const tokenPageUrl = `https://ghp_page_single_token_abc123@${LONG_SPACELESS_HOST}/v1/checkout?api_key=sk_live_secret_xyz`;
    const userPassPageUrl = `https://ops_user:pw_page_secret_777@${LONG_SPACELESS_HOST}/admin?token=tok_secret_888`;

    const envToken = makeEnv('cred-token', {
      name: '单令牌代理环境',
      proxy: tokenProxy,
      currentUrl: tokenPageUrl,
      spaces: [
        {
          id: 'person',
          label: '我的',
          owner: 'human',
          activeTabId: 't-tok',
          tabs: [
            {
              id: 't-tok',
              space: 'person',
              url: tokenPageUrl,
              title: 'Checkout',
              loading: false,
              audible: false,
              muted: false,
              createdAt: '2026-12-25T00:00:00.000Z',
            },
          ],
        },
      ],
    });
    const envUserPass = makeEnv('cred-userpass', {
      name: '账密代理环境',
      proxy: userPassProxy,
      currentUrl: userPassPageUrl,
      spaces: [
        {
          id: 'person',
          label: '我的',
          owner: 'human',
          activeTabId: 't-up',
          tabs: [
            {
              id: 't-up',
              space: 'person',
              url: userPassPageUrl,
              title: 'Admin',
              loading: false,
              audible: false,
              muted: false,
              createdAt: '2026-12-25T00:00:00.000Z',
            },
          ],
        },
      ],
    });

    const { rerender } = render(
      <TooltipProvider>
        <EnvironmentFleetWall
          environments={[envToken, envUserPass]}
          selected={envToken.id}
          onOpenEnvironment={vi.fn()}
          onStart={vi.fn()}
          onHibernate={vi.fn()}
          onTakeover={vi.fn()}
          onRelease={vi.fn()}
          onClose={vi.fn()}
        />
        <SplitStagePane current={envToken} onStart={vi.fn()} onTabCreate={vi.fn()} />
        <EnvironmentAddressBar
          envId={envToken.id}
          proxy={envToken.proxy}
          spaceId="person"
          url={envToken.currentUrl!}
          loading={false}
          editable
          running
          canGoBack={false}
          canGoForward={false}
          inspectorOpen={false}
          devToolsOpen={false}
          devToolsDock="right"
          zoomFactor={1}
          viewportPreset="auto"
          pluginPopovers={[]}
          pluginStatusBadges={[]}
          pluginInspectorTabs={[]}
          pluginRailPages={[]}
          onToggleInspector={vi.fn()}
          onToggleDevTools={vi.fn()}
          onChangeDevToolsDock={vi.fn()}
          onResetZoom={vi.fn()}
          onOpenFind={vi.fn()}
          onNavigate={vi.fn()}
        />
      </TooltipProvider>,
    );

    const fleetEl = document.querySelector<HTMLElement>('[data-slot="fleet-wall"]')!;
    const fleetText = fleetEl.textContent ?? '';
    expect(fleetText).not.toContain('ghp_super_secret_single_token_987654321');
    expect(fleetText).not.toContain('alice_ops');
    expect(fleetText).not.toContain('hunter2_plaintext_pw_999');
    expect(fleetText).not.toContain('ghp_page_single_token_abc123');
    expect(fleetText).not.toContain('sk_live_secret_xyz');
    expect(fleetText).not.toContain('pw_page_secret_777');
    expect(fleetText).not.toContain('tok_secret_888');
    expect(fleetText).toContain(`${LONG_SPACELESS_HOST}:8080`);
    expect(fleetText).toContain(`${LONG_SPACELESS_HOST}:1080`);

    const splitHeaderText = document.querySelector('[data-slot="split-pane-header-person"]')?.textContent ?? '';
    expect(splitHeaderText).not.toContain('ghp_page_single_token_abc123');
    expect(splitHeaderText).not.toContain('sk_live_secret_xyz');

    const egressEl = document.querySelector<HTMLElement>('[data-slot="address-egress-label"]')!;
    expect(egressEl.textContent).toBe(`${LONG_SPACELESS_HOST}:8080`);
    expect(egressEl.textContent).not.toContain('ghp_super_secret_single_token_987654321');
    expect(egressEl.className).toContain('truncate');

    // 切换 user:pass@ 代理到地址栏和分屏头再验一次
    rerender(
      <TooltipProvider>
        <SplitStagePane current={envUserPass} onStart={vi.fn()} onTabCreate={vi.fn()} />
        <EnvironmentAddressBar
          envId={envUserPass.id}
          proxy={envUserPass.proxy}
          spaceId="person"
          url={envUserPass.currentUrl!}
          loading={false}
          editable
          running
          canGoBack={false}
          canGoForward={false}
          inspectorOpen={false}
          devToolsOpen={false}
          devToolsDock="right"
          zoomFactor={1}
          viewportPreset="auto"
          pluginPopovers={[]}
          pluginStatusBadges={[]}
          pluginInspectorTabs={[]}
          pluginRailPages={[]}
          onToggleInspector={vi.fn()}
          onToggleDevTools={vi.fn()}
          onChangeDevToolsDock={vi.fn()}
          onResetZoom={vi.fn()}
          onOpenFind={vi.fn()}
          onNavigate={vi.fn()}
        />
      </TooltipProvider>,
    );
    expect(document.querySelector('[data-slot="split-pane-header-person"]')?.textContent).not.toContain(
      'pw_page_secret_777',
    );
    expect(document.querySelector('[data-slot="split-pane-header-person"]')?.textContent).not.toContain(
      'tok_secret_888',
    );
    const egressUserPass = document.querySelector<HTMLElement>('[data-slot="address-egress-label"]')!;
    expect(egressUserPass.textContent).toBe(`${LONG_SPACELESS_HOST}:1080`);
    expect(egressUserPass.textContent).not.toContain('alice_ops');
    expect(egressUserPass.textContent).not.toContain('hunter2_plaintext_pw_999');
  });

  it('c) 0 环境 / 1 环境 / 200+ 环境列表下巡检墙、检查器与舞台渲染不崩，0 环境无重复空态 CTA', () => {
    const onClose = vi.fn();

    // 1) 0 环境：巡检墙空态给出清晰返回工作区引导且无重复「新建环境」CTA；舞台空态仅 1 个新建 CTA
    const { rerender } = render(
      <TooltipProvider>
        <EnvironmentFleetWall
          environments={[]}
          onOpenEnvironment={vi.fn()}
          onStart={vi.fn()}
          onHibernate={vi.fn()}
          onTakeover={vi.fn()}
          onRelease={vi.fn()}
          onClose={onClose}
        />
        <EnvironmentStage
          current={undefined}
          events={[]}
          snapshotLoading={false}
          onRefreshSnapshot={vi.fn()}
          onReadCookies={vi.fn()}
          consoleEntries={[]}
          networkEntries={[]}
          netRules={[]}
          netHits={[]}
          onNetRuleToggle={vi.fn()}
          stageRef={createRef<HTMLDivElement>()}
          onStart={vi.fn()}
          onStartAndNavigate={vi.fn()}
          onTabSelect={vi.fn()}
          onTabClose={vi.fn()}
          onTabCreate={vi.fn()}
          onTabReopen={vi.fn()}
          onNavigate={vi.fn()}
        />
      </TooltipProvider>,
    );

    const fleetEmptyReturn = document.querySelector<HTMLButtonElement>('[data-slot="fleet-empty-return"]')!;
    expect(fleetEmptyReturn).not.toBeNull();
    fireEvent.click(fleetEmptyReturn);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(document.querySelectorAll('[data-slot="stage-create-env-button"]')).toHaveLength(1);
    expect(document.querySelector('[data-slot="fleet-wall"]')?.textContent).not.toContain('新建环境');

    // 2) 1 环境 + 3) 205 个环境列表（混合运行/休眠/停机）+ 检查器大列表渲染不崩
    const oneEnv = makeEnv('solo-1');
    const largeEnvs: Environment[] = Array.from({ length: 205 }, (_, idx) =>
      makeEnv(`env-${idx + 1}`, {
        name: `节点-${idx + 1}`,
        status: idx % 3 === 0 ? 'running' : idx % 3 === 1 ? 'dormant' : 'stopped',
        order: idx,
      }),
    );

    rerender(
      <TooltipProvider>
        <EnvironmentFleetWall
          environments={[oneEnv]}
          selected={oneEnv.id}
          onOpenEnvironment={vi.fn()}
          onStart={vi.fn()}
          onHibernate={vi.fn()}
          onTakeover={vi.fn()}
          onRelease={vi.fn()}
          onClose={onClose}
        />
      </TooltipProvider>,
    );
    expect(document.querySelectorAll('[data-slot="fleet-card"]')).toHaveLength(1);

    rerender(
      <TooltipProvider>
        <EnvironmentFleetWall
          environments={largeEnvs}
          selected={largeEnvs[0]!.id}
          onOpenEnvironment={vi.fn()}
          onStart={vi.fn()}
          onHibernate={vi.fn()}
          onTakeover={vi.fn()}
          onRelease={vi.fn()}
          onClose={onClose}
        />
        <EnvironmentInspector
          current={largeEnvs[0]}
          events={Array.from({ length: 220 }, (_, i) => ({
            id: `ev-${i}`,
            environmentId: largeEnvs[0]!.id,
            actor: i % 2 === 0 ? 'agent' : 'human',
            type: 'nav.goto',
            message: `event #${i}`,
            createdAt: '2026-12-25T01:02:03.000Z',
          }))}
          snapshotLoading={false}
          consoleEntries={[]}
          networkEntries={[]}
          netRules={[]}
          netHits={[]}
          onNetRuleToggle={vi.fn()}
          activeTab="events"
          onTabChange={vi.fn()}
          onRefreshSnapshot={vi.fn()}
        />
      </TooltipProvider>,
    );
    // F12 + F16 + G5：筛选计数仍准确反映全部 205 个环境，实际挂载 DOM 受视口虚拟化硬上界约束（远低于 50）
    expect(document.querySelector('[data-slot="fleet-filter-all"]')?.closest('label')?.textContent).toContain('205');
    const mountedCards = document.querySelectorAll('[data-slot="fleet-card"]').length;
    expect(mountedCards).toBeGreaterThan(0);
    expect(mountedCards).toBeLessThan(50);
    expect(document.querySelectorAll('[data-slot="event-row"]')).toHaveLength(120);
  });

  it('d) ZWJ 复合 Emoji 在 getEnvIdentity / EnvIdentityAvatar 中首字完整保留不劈裂', () => {
    const familyName = '👨‍👩‍👧‍👦 运营号';
    const flagName = '🇨🇳 旗舰店';
    const rainbowFlag = '🏳️‍🌈 灰度环境';

    expect(envIdentityInitial(familyName)).toBe('👨‍👩‍👧‍👦');
    expect(getEnvIdentity('env-family', familyName).initial).toBe('👨‍👩‍👧‍👦');
    expect(envIdentityInitial(flagName)).toBe('🇨🇳');
    expect(envIdentityInitial(rainbowFlag)).toBe('🏳️‍🌈');

    render(
      <div>
        <EnvIdentityAvatar envId="env-family" name={familyName} status="running" />
        <EnvIdentityAvatar envId="env-flag" name={flagName} status="dormant" />
        <EnvIdentityAvatar envId="env-rainbow" name={rainbowFlag} status="stopped" />
      </div>,
    );

    const chips = [...document.querySelectorAll<HTMLElement>('[data-slot="env-identity-chip"]')];
    expect(chips).toHaveLength(3);
    expect(chips[0]?.textContent).toBe('👨‍👩‍👧‍👦');
    expect(chips[1]?.textContent).toBe('🇨🇳');
    expect(chips[2]?.textContent).toBe('🏳️‍🌈');
    for (const chip of chips) {
      expect(chip.textContent).not.toContain('\uFFFD');
    }
  });

  it('e) stageReplaced=true 短路页面快捷键；底部检查器控制台搜索、级别过滤、长日志展开与本地时区渲染正常', () => {
    let shortcutHandler: ((shortcut: BrowserShortcut) => void) | undefined;
    const mocks = installMockEnvApi({
      onBrowserShortcut: vi.fn((cb: (shortcut: BrowserShortcut) => void) => {
        shortcutHandler = cb;
        return () => {};
      }),
    });

    const onTabCreate = vi.fn();
    const onTabClose = vi.fn();
    const onTabReopen = vi.fn();
    const onTabSelect = vi.fn();
    const onNavigate = vi.fn();

    const longLogMessage =
      'TypeError: Failed to hydrate checkout module because upstream payload exceeded safe threshold :: ' +
      'trace_segment_0123456789_'.repeat(8);
    const sampleIso = '2026-12-25T01:02:03.000Z';
    const consoleEntries: ConsoleEntry[] = [
      { id: 1, level: 'error', message: longLogMessage, line: 88, source: 'checkout.js', at: sampleIso },
      {
        id: 2,
        level: 'warn',
        message: 'Deprecated cookie SameSite attribute',
        line: 12,
        source: 'auth.js',
        at: sampleIso,
      },
      { id: 3, level: 'info', message: 'Hydration completed cleanly', line: 4, source: 'main.js', at: sampleIso },
    ];

    setInspectorDock('bottom');
    setInspectorTab('console');
    setInspectorOpen(true);

    render(
      <TooltipProvider>
        <EnvironmentStage
          current={makeEnv('stage-guard')}
          events={[]}
          snapshotLoading={false}
          onRefreshSnapshot={vi.fn()}
          onReadCookies={vi.fn()}
          consoleEntries={consoleEntries}
          networkEntries={[]}
          netRules={[]}
          netHits={[]}
          onNetRuleToggle={vi.fn()}
          stageRef={createRef<HTMLDivElement>()}
          stageReplaced
          onStart={vi.fn()}
          onStartAndNavigate={vi.fn()}
          onTabSelect={onTabSelect}
          onTabClose={onTabClose}
          onTabCreate={onTabCreate}
          onTabReopen={onTabReopen}
          onNavigate={onNavigate}
        />
      </TooltipProvider>,
    );

    const blockedShortcuts: BrowserShortcut[] = [
      'newTab',
      'closeTab',
      'reopenTab',
      'reload',
      'hardReload',
      'focusAddress',
      'find',
      'findNext',
      'findPrev',
      'zoomIn',
      'zoomOut',
      'zoomReset',
      'print',
      'savePage',
      'devtools',
      'inspector',
      'quickAutofill',
      { selectTab: 1 },
    ];

    act(() => {
      for (const sc of blockedShortcuts) {
        shortcutHandler?.(sc);
      }
    });

    expect(onTabCreate).not.toHaveBeenCalled();
    expect(onTabClose).not.toHaveBeenCalled();
    expect(onTabReopen).not.toHaveBeenCalled();
    expect(onTabSelect).not.toHaveBeenCalled();
    expect(onNavigate).not.toHaveBeenCalled();
    expect(mocks.api.openDevTools).not.toHaveBeenCalled();
    expect(mocks.api.setZoom).not.toHaveBeenCalled();
    expect(mocks.api.printPage).not.toHaveBeenCalled();
    expect(mocks.api.savePage).not.toHaveBeenCalled();
    expect(mocks.openPopover).not.toHaveBeenCalled();

    // 底部检查器 + 控制台面板：本地时区、级别过滤、搜索与长日志点击展开
    const expectedLocalClock = formatLocalTime(sampleIso);
    const timeCells = [...document.querySelectorAll('[data-slot="console-row-time"]')];
    expect(timeCells).toHaveLength(3);
    expect(timeCells[0]?.textContent).toBe(expectedLocalClock);

    // 级别过滤：错误 / 警告 / 日志 / 全部
    fireEvent.click(document.querySelector('[data-slot="console-filter-error"]')!);
    expect(document.querySelectorAll('[data-slot="console-row"]')).toHaveLength(1);

    // 长日志点击展开与再次点击收起
    const errorRow = document.querySelector<HTMLButtonElement>('[data-slot="console-row"]')!;
    const msgSpan = errorRow.querySelector<HTMLElement>('[data-slot="console-row-message"]')!;
    expect(errorRow.dataset.expanded).toBe('false');
    expect(msgSpan.className).toContain('truncate');
    fireEvent.click(errorRow);
    expect(errorRow.dataset.expanded).toBe('true');
    expect(msgSpan.className).toContain('whitespace-pre-wrap');

    // 清空过滤恢复全部 3 条
    fireEvent.click(document.querySelector('[data-slot="console-clear-filter"]')!);
    expect(document.querySelectorAll('[data-slot="console-row"]')).toHaveLength(3);

    // 搜索关键词过滤 + IME 期间按 Escape 不误清搜索
    const searchInput = screen.getByRole('textbox', { name: '筛选控制台日志' }) as HTMLInputElement;
    fireEvent.change(searchInput, { target: { value: 'SameSite' } });
    expect(document.querySelectorAll('[data-slot="console-row"]')).toHaveLength(1);

    fireEvent.keyDown(searchInput, { key: 'Escape', isComposing: true, keyCode: 229 });
    expect(searchInput.value).toBe('SameSite');

    fireEvent.keyDown(searchInput, { key: 'Escape' });
    expect(searchInput.value).toBe('');
    expect(document.querySelectorAll('[data-slot="console-row"]')).toHaveLength(3);
  });
});
