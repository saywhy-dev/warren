import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { toast } from 'sonner';
import { describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/ui/tooltip';
import { NetRulesPanel } from '@/features/environments/inspector-panels';
import { AgentPanel } from '@/features/settings/agent-panel';
import { ApprovalPanel } from '@/features/settings/approval-panel';
import { BrowserPanel } from '@/features/settings/browser-panel';
import { DiagnosticsPanel } from '@/features/settings/diagnostics-panel';
import { GeneralPanel } from '@/features/settings/general-panel';
import { MemoryAttributionTabs } from '@/features/settings/memory-attribution-tabs';
import { MemoryOverviewCard } from '@/features/settings/memory-overview-card';
import { MemoryPolicyForm } from '@/features/settings/memory-policy-form';
import { SettingsPage } from '@/features/settings/settings-page';
import { getNavigationSnapshot } from '@/state/navigation-store';
import { refreshPluginsAndSettings } from '@/state/plugin-store';
import type { Environment, MemorySnapshot, SystemDiagnosticsReport } from '@shared/types';
import { installMockEnvApi } from './setup';

function makeEnv(id: string, name: string): Environment {
  return {
    id,
    name,
    storagePath: `/tmp/${id}`,
    createdBy: 'human',
    status: 'stopped',
    headed: true,
    order: 0,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    owner: 'none',
    activeSpaceId: 'person',
    spaces: [],
  };
}

describe('v2.1 Wave Δ-3 回归：设置中心 10 项体验债与检查器引导', () => {
  it('C-11/C-13/C-15/C-20/E-10: GeneralPanel 校验 openDataDir、切换皮肤前确认清空覆写、展示主题提示、检查更新对齐卡片内', async () => {
    const toastErrorSpy = vi.spyOn(toast, 'error').mockImplementation(() => '');
    const openOverlay = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const mocks = installMockEnvApi({
      openDataDir: vi.fn(async () => ({ opened: false })),
      openOverlay: openOverlay as unknown as import('@shared/types').EnvApi['openOverlay'],
      settings: vi.fn(async () => ({
        controlPolicy: 'ask' as const,
        pluginPolicy: 'ask' as const,
        theme: 'dark' as const,
        skin: 'neutral',
        skinOverrides: { dark: { accent: '#22c55e' } },
      })),
    });
    await refreshPluginsAndSettings(false);

    render(<GeneralPanel />);

    // C-20: 渲染 THEME_OPTIONS.hint
    expect(screen.getByText('低噪中性暗色工作台（默认）')).toBeTruthy();
    expect(screen.getByText('柔白清爽日间配色')).toBeTruthy();
    expect(screen.getByText('随系统深浅外观自动切换')).toBeTruthy();

    // E-10: 「检查更新」按钮位于 ItemActions 内而非 SettingsSection.actions 外缘
    const checkUpdateBtn = screen.getByRole('button', { name: '检查更新' });
    expect(checkUpdateBtn.closest('[data-slot="item-actions"]')).not.toBeNull();

    // C-15 & E-15: 无裸 WARREN_HOME 主标题，按钮文案统一「打开数据目录」
    expect(screen.queryByText(/WARREN_HOME/)).toBeNull();
    const openDirBtn = screen.getByRole('button', { name: '打开数据目录' });

    // C-11: openDataDir() 返回 { opened: false } 显式提示错误
    fireEvent.click(openDirBtn);
    await waitFor(() => {
      expect(toastErrorSpy).toHaveBeenCalledWith(
        '打开数据目录失败',
        expect.objectContaining({ description: expect.any(String) }),
      );
    });

    // C-13: 存在 skinOverrides 时切换内置皮肤先弹确认，取消不写，确认后清空并重置 jsonDraft
    fireEvent.click(document.querySelector('[data-slot="skin-customizer-toggle"]')!);
    const textarea = screen.getByPlaceholderText(/#22c55e/) as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: '{"accent":"#22c55e"}' } });

    const paperOption = document.querySelector<HTMLElement>('[data-slot="skin-option-paper"]')!;
    fireEvent.click(paperOption);
    await waitFor(() => expect(openOverlay).toHaveBeenCalledTimes(1));
    expect(mocks.api.setSettings).not.toHaveBeenCalled();
    expect(textarea.value).toBe('{"accent":"#22c55e"}');

    fireEvent.click(paperOption);
    await waitFor(() => {
      expect(openOverlay).toHaveBeenCalledTimes(2);
      expect(mocks.api.setSettings).toHaveBeenCalledWith({ skin: 'paper', skinOverrides: {} });
      expect(textarea.value).toBe('');
    });

    toastErrorSpy.mockRestore();
  });

  it('C-11/C-14/E-12: DiagnosticsPanel 校验 openDataDir、跳转浏览器清历史、告警项提供直达修复动作', async () => {
    const toastErrorSpy = vi.spyOn(toast, 'error').mockImplementation(() => '');
    const report: SystemDiagnosticsReport = {
      generatedAt: '2026-12-26T00:00:00.000Z',
      appVersion: '0.2.0',
      electronVersion: '45.5.0',
      nodeVersion: '22.0.0',
      platform: 'darwin (arm64)',
      dataDir: '/tmp/warren-test',
      checks: [
        { id: 'sqlite', label: '本地数据库引擎', status: 'ok', detail: '日志模式 wal' },
        { id: 'skills', label: 'CLI Skill 接入状态', status: 'warn', detail: '1/3 个目录已安装（1 处待更新）' },
        { id: 'plugins', label: '插件工作进程', status: 'warn', detail: '已安装 2 个 · 1 个存在异常' },
      ],
    };
    installMockEnvApi({
      systemDoctor: vi.fn(async () => report),
      openDataDir: vi.fn(async () => ({ opened: false })),
    });

    render(<DiagnosticsPanel active />);
    await waitFor(() => expect(screen.getByText('CLI Skill 接入状态')).toBeTruthy());

    // C-11
    fireEvent.click(screen.getByRole('button', { name: '打开数据目录' }));
    await waitFor(() => {
      expect(toastErrorSpy).toHaveBeenCalledWith('打开数据目录失败', expect.anything());
    });

    // E-12: 告警行提供直达按钮并切换设置分节
    fireEvent.click(screen.getByRole('button', { name: '前往同步' }));
    expect(getNavigationSnapshot().settingsSection).toBe('agent');

    fireEvent.click(screen.getByRole('button', { name: '前往插件管理' }));
    expect(getNavigationSnapshot().settingsSection).toBe('plugins');

    // C-14: 移除重复清理历史按钮，改为跳转浏览器设置
    expect(screen.queryByRole('button', { name: /清理地址历史/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /前往浏览器设置清理历史/ }));
    expect(getNavigationSnapshot().settingsSection).toBe('browser');

    toastErrorSpy.mockRestore();
  });

  it('C-14/C-20: MemoryOverviewCard 分段条总宽不超 100%，批量清理/休眠取消时不执行', async () => {
    const openOverlay = vi.fn(async () => false);
    const mocks = installMockEnvApi({
      openOverlay: openOverlay as unknown as import('@shared/types').EnvApi['openOverlay'],
    });
    const snap: MemorySnapshot = {
      capturedAt: new Date().toISOString(),
      totalMemoryKb: 1000 * 1024,
      systemTotalKb: 16 * 1024 * 1024,
      systemFreeKb: 8 * 1024 * 1024,
      softLimitMb: 6144,
      pressure: 'normal',
      reclaimableMemoryKb: 200 * 1024,
      breakdown: {
        environmentsKb: 990 * 1024,
        pluginsKb: 3 * 1024,
        shellKb: 3 * 1024,
        systemKb: 4 * 1024,
      },
      counts: {
        totalEnvs: 2,
        runningEnvs: 2,
        dormantEnvs: 0,
        activeTabs: 2,
        sleepingTabs: 0,
        runningPlugins: 1,
        processCount: 4,
      },
      environments: [],
      plugins: [],
      processes: [],
    };

    render(
      <TooltipProvider>
        <MemoryOverviewCard
          snapshot={snap}
          loading={false}
          busyAction={null}
          onRefresh={vi.fn()}
          onRunAction={async (_key, fn) => fn()}
        />
      </TooltipProvider>,
    );

    const widths = ['environments', 'plugins', 'shell', 'system'].map((key) => {
      const el = document.querySelector<HTMLElement>(`[data-slot="memory-segment-${key}"]`);
      return el ? Number.parseFloat(el.style.width) : 0;
    });
    const sum = widths.reduce((acc, w) => acc + w, 0);
    expect(sum).toBeLessThanOrEqual(100.01);
    expect(widths.every((w) => w >= 1.5)).toBe(true);

    // 取消确认不执行批量动作
    fireEvent.click(screen.getByRole('button', { name: /休眠全部后台环境/ }));
    await waitFor(() => expect(openOverlay).toHaveBeenCalledTimes(1));
    expect(mocks.api.hibernateBackground).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: /清理 HTTP 缓存/ }));
    await waitFor(() => expect(openOverlay).toHaveBeenCalledTimes(2));
    expect(mocks.api.clearAllCaches).not.toHaveBeenCalled();
  });

  it('C-17/C-15/C-20: MemoryPolicyForm 零值显「不自动休眠 / 不限制」；MemoryAttributionTabs 运行模式中文化且无安全沙箱误导', async () => {
    render(
      <MemoryPolicyForm
        settings={{
          controlPolicy: 'ask',
          pluginPolicy: 'ask',
          maxRunning: 0,
          idleHibernateMinutes: 0,
        }}
        onSave={vi.fn(async () => {})}
      />,
    );
    const summary = document.querySelector('[data-slot="memory-advanced-toggle"]')?.textContent ?? '';
    expect(summary).toContain('不限制');
    expect(summary).toContain('不自动休眠');
    expect(summary).not.toContain('闲置 0m');

    const snap: MemorySnapshot = {
      capturedAt: new Date().toISOString(),
      totalMemoryKb: 120 * 1024,
      systemTotalKb: 16 * 1024 * 1024,
      systemFreeKb: 8 * 1024 * 1024,
      softLimitMb: 6144,
      pressure: 'normal',
      reclaimableMemoryKb: 0,
      breakdown: { environmentsKb: 0, pluginsKb: 120 * 1024, shellKb: 0, systemKb: 0 },
      counts: {
        totalEnvs: 0,
        runningEnvs: 0,
        dormantEnvs: 0,
        activeTabs: 0,
        sleepingTabs: 0,
        runningPlugins: 2,
        processCount: 2,
      },
      environments: [],
      plugins: [
        {
          id: 'p-host',
          name: '宿主插件',
          runtime: 'host',
          status: 'running',
          memoryKb: 80 * 1024,
          cpuPercent: 0.2,
        },
        {
          id: 'p-sb',
          name: '隔离插件',
          runtime: 'sandbox',
          status: 'running',
          memoryKb: 40 * 1024,
          cpuPercent: 0.1,
        },
      ],
      processes: [],
    };
    render(
      <TooltipProvider>
        <MemoryAttributionTabs snapshot={snap} busyAction={null} onTogglePin={vi.fn()} onRunAction={vi.fn()} />
      </TooltipProvider>,
    );
    fireEvent.click(screen.getByRole('tab', { name: /插件进程/ }));
    await waitFor(() => {
      expect(screen.getByText('宿主进程')).toBeTruthy();
      expect(screen.getByText('隔离上下文')).toBeTruthy();
      expect(screen.queryByText(/安全沙箱/)).toBeNull();
    });
  });

  it('C-18: BrowserPanel/ApprovalPanel 筛选与重置，AgentPanel 路径 title 与折行，SettingsPage 响应式侧栏', async () => {
    installMockEnvApi({
      domainPrefs: vi.fn(async () => [
        {
          envId: 'env-a',
          origin: 'https://alpha.example.com',
          zoomFactor: 1.25,
          updatedAt: '2026-12-01T00:00:00.000Z',
        },
        {
          envId: 'env-b',
          origin: 'https://beta.example.com',
          zoomFactor: 0.9,
          updatedAt: '2026-12-01T00:00:00.000Z',
        },
      ]),
      agentSkills: vi.fn(async () => [
        {
          id: 'claude',
          label: 'Claude Code',
          path: '/Users/example/.claude/skills/warren/SKILL.md',
          installed: true,
          upToDate: true,
        },
      ]),
    });

    render(<BrowserPanel active />);
    await waitFor(() => expect(screen.getByText('https://alpha.example.com')).toBeTruthy());
    fireEvent.change(screen.getByRole('textbox', { name: '筛选按域浏览偏好' }), { target: { value: 'beta' } });
    expect(screen.queryByText('https://alpha.example.com')).toBeNull();
    expect(screen.getByText('https://beta.example.com').getAttribute('title')).toBe('https://beta.example.com');

    render(<ApprovalPanel environments={[makeEnv('env-1', '店铺主号'), makeEnv('env-2', '测试沙盘')]} />);
    fireEvent.change(screen.getByRole('textbox', { name: '筛选环境审批覆盖' }), { target: { value: '沙盘' } });
    expect(screen.queryByText(/店铺主号/)).toBeNull();
    expect(screen.getByText(/测试沙盘/)).toBeTruthy();

    render(<AgentPanel />);
    await waitFor(() => {
      const pathEl = screen.getByText('/Users/example/.claude/skills/warren/SKILL.md');
      expect(pathEl.getAttribute('title')).toBe('/Users/example/.claude/skills/warren/SKILL.md');
    });

    render(
      <TooltipProvider>
        <SettingsPage
          section="general"
          onSectionChange={vi.fn()}
          onChanged={vi.fn()}
          pluginSections={[]}
          pluginErrors={[]}
          plugins={[]}
          environments={[]}
        />
      </TooltipProvider>,
    );
    const sidebar = document.querySelector('[data-slot="settings-page"] .border-r');
    expect(sidebar?.className).toContain('w-[clamp(160px,24vw,220px)]');
  });

  it('E-13: NetRulesPanel 移除过期全局「代理」页指引并复制带 envId 的完整 warren net rule add 示例', async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });

    render(<NetRulesPanel envId="shop-jp" rules={[]} hits={[]} onToggle={vi.fn()} />);

    expect(screen.queryByText(/全局「代理」页/)).toBeNull();
    expect(screen.getByText(/Whistle 插件/)).toBeTruthy();

    fireEvent.click(document.querySelector('[data-slot="net-rule-copy-cmd"]')!);
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith(`warren net rule add shop-jp --match='*/api/*' --mock='{"id":1}'`);
    });
  });
});
