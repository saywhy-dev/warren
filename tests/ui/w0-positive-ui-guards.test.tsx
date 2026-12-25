import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CreateEnvCard } from '@/app/overlay-dialogs';
import { EnvironmentFleetWall } from '@/features/environments/environment-fleet-wall';
import { GeneralPanel } from '@/features/settings/general-panel';
import { refreshPluginsAndSettings } from '@/state/plugin-store';
import { hostEnvApi } from '@/lib/host-bridge';
import type { AppSettings, ConsoleEntry, Environment } from '@shared/types';
import { validateProxyUrl } from '@shared/validation';
import { installControllableBridge, installControllableMethod } from './helpers/controllable-bridge';
import { installMockEnvApi } from './setup';

function makeEnv(id: string, overrides: Partial<Environment> = {}): Environment {
  return {
    id,
    name: id,
    storagePath: `/tmp/warren-${id}`,
    createdBy: 'human',
    status: 'running',
    headed: true,
    order: 0,
    createdAt: '2026-12-25T00:00:00.000Z',
    updatedAt: '2026-12-25T00:00:00.000Z',
    owner: 'none',
    activeSpaceId: 'person',
    spaces: [],
    ...overrides,
  };
}

function makeConsoleEntry(message: string): ConsoleEntry {
  return { level: 'info', message, line: 1, source: 'test.js', at: '2026-12-25T00:00:00.000Z' };
}

describe('W0 正向 UI 守护与可控异步测试桥', () => {
  beforeEach(() => {
    document.documentElement.dataset.theme = 'dark';
    document.documentElement.classList.add('dark');
    installMockEnvApi();
  });

  afterEach(async () => {
    installMockEnvApi();
    await refreshPluginsAndSettings(false);
    document.documentElement.dataset.theme = 'dark';
    document.documentElement.classList.add('dark');
  });

  it('controllable-bridge 支持乱序先发后回 resolve、持久化 reject 注入与调用历史记录', async () => {
    const originalConsole = hostEnvApi.console;
    const consoleHandle = installControllableMethod('console');
    const completionOrder: string[] = [];

    const first = hostEnvApi.console('env-a').then((rows) => {
      completionOrder.push(rows[0]?.message ?? '');
      return rows;
    });
    const second = hostEnvApi.console('env-b').then((rows) => {
      completionOrder.push(rows[0]?.message ?? '');
      return rows;
    });

    expect(consoleHandle.calls).toHaveLength(2);
    expect(consoleHandle.pending).toHaveLength(2);
    expect(consoleHandle.calls[0]?.args).toEqual(['env-a']);
    expect(consoleHandle.calls[1]?.args).toEqual(['env-b']);

    // 乱序：第二次请求先返回，第一次请求仍保持 pending
    consoleHandle.resolve(1, [makeConsoleEntry('second')]);
    await second;
    expect(completionOrder).toEqual(['second']);
    expect(consoleHandle.calls[0]?.status).toBe('pending');
    expect(consoleHandle.calls[1]?.status).toBe('resolved');

    consoleHandle.resolve(0, [makeConsoleEntry('first')]);
    await first;
    expect(completionOrder).toEqual(['second', 'first']);
    expect(consoleHandle.pending).toHaveLength(0);

    // 注入 reject
    const third = hostEnvApi.console('env-c');
    const diskError = new Error('SQLITE_FULL: 磁盘空间不足');
    consoleHandle.rejectLatest(diskError);
    await expect(third).rejects.toThrow('SQLITE_FULL');
    expect(consoleHandle.calls[2]?.status).toBe('rejected');

    consoleHandle.restore();
    expect(hostEnvApi.console).toBe(originalConsole);

    // 批量桥共享跨方法递增调用顺序，且对重名方法去重、restore() 仅还原自身包装
    const originalSettings = hostEnvApi.settings;
    const bridge = installControllableBridge(['settings', 'console', 'console']);
    const settingsPromise = hostEnvApi.settings();
    const consolePromise = hostEnvApi.console('env-x');
    expect(bridge.calls.map((c) => c.method)).toEqual(['settings', 'console']);
    expect(bridge.calls.map((c) => c.globalOrder)).toEqual([0, 1]);
    bridge.methods.console.resolve(0, []);
    bridge.methods.settings.resolve(0, { controlPolicy: 'ask', pluginPolicy: 'ask', theme: 'light' });
    await Promise.all([settingsPromise, consolePromise]);

    // 嵌套包装错序 restore() 不应覆写外层 mock
    const inner = installControllableMethod('console');
    const outer = installControllableMethod('console');
    const outerMock = outer.mock;
    inner.restore();
    expect(hostEnvApi.console).toBe(outerMock);
    outer.restore();
    expect(hostEnvApi.console).toBe(inner.mock);
    inner.restore();

    bridge.restoreAll();
    expect(hostEnvApi.settings).toBe(originalSettings);
    expect(hostEnvApi.console).toBe(originalConsole);
  });

  it('新建环境弹窗代理漏协议报错后保留已填环境名草稿，补齐协议后创建成功', async () => {
    const create = vi.fn(
      async (input: { id: string; name?: string; proxy?: string; startUrl?: string; headed?: boolean }) => {
        const normalizedProxy = validateProxyUrl(input.proxy);
        return makeEnv(input.id, {
          name: input.name ?? input.id,
          proxy: normalizedProxy ?? undefined,
          status: 'stopped',
        });
      },
    );
    const resolveOverlay = vi.fn(async () => {});
    installMockEnvApi({ create, resolveOverlay });

    render(<CreateEnvCard />);

    const nameInput = screen.getByLabelText('环境名称') as HTMLInputElement;
    const proxyInput = screen.getByLabelText('代理') as HTMLInputElement;
    fireEvent.change(nameInput, { target: { value: 'shop-main' } });
    fireEvent.change(proxyInput, { target: { value: '127.0.0.1:7890' } });
    fireEvent.click(screen.getByRole('button', { name: '创建' }));

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('缺少协议前缀');
    expect(alert.textContent).toContain('http://');
    expect(nameInput.value).toBe('shop-main');
    expect(proxyInput.value).toBe('127.0.0.1:7890');
    expect(create).not.toHaveBeenCalled();
    expect(resolveOverlay).not.toHaveBeenCalled();

    // 修正代理协议后重试创建成功
    fireEvent.change(proxyInput, { target: { value: 'http://127.0.0.1:7890' } });
    fireEvent.click(screen.getByRole('button', { name: '创建' }));

    await waitFor(() => {
      expect(create).toHaveBeenCalledTimes(1);
      expect(resolveOverlay).toHaveBeenCalledTimes(1);
    });
    expect(create).toHaveBeenLastCalledWith(
      expect.objectContaining({
        name: 'shop-main',
        proxy: 'http://127.0.0.1:7890',
      }),
    );
    expect(resolveOverlay).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'shop-main',
        proxy: 'http://127.0.0.1:7890',
      }),
    );
  });

  it('巡检墙搜索无匹配结果时显示空状态，点击重置筛选后恢复全部环境与筛选芯片', () => {
    const envs = [makeEnv('alpha', { name: '主账号' }), makeEnv('beta', { name: '测试节点', status: 'dormant' })];
    render(
      <EnvironmentFleetWall
        environments={envs}
        selected="alpha"
        onOpenEnvironment={vi.fn()}
        onStart={vi.fn()}
        onHibernate={vi.fn()}
        onTakeover={vi.fn()}
        onRelease={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    expect(document.querySelector('[data-slot="fleet-filter-all"]')?.getAttribute('data-active')).toBe('true');
    expect(document.querySelectorAll('[data-slot="fleet-card"]')).toHaveLength(2);

    // 先在默认「全部」视图（初始 2 张卡片真实可见）验证搜索关键词过滤 2 -> 0 并呈现空态
    const searchInput = screen.getByRole('textbox', { name: '筛选巡检环境' }) as HTMLInputElement;
    fireEvent.change(searchInput, { target: { value: '__no_such_env__' } });
    expect(document.querySelectorAll('[data-slot="fleet-card"]')).toHaveLength(0);
    expect(screen.getByText('没有符合条件的环境')).toBeTruthy();

    fireEvent.click(document.querySelector('[data-slot="fleet-empty-reset"]')!);
    expect(searchInput.value).toBe('');
    expect(document.querySelector('[data-slot="fleet-filter-all"]')?.getAttribute('data-active')).toBe('true');
    expect(document.querySelectorAll('[data-slot="fleet-card"]')).toHaveLength(2);

    // 再单独验证 AI 活跃筛选芯片与一键重置恢复
    fireEvent.click(document.querySelector('[data-slot="fleet-filter-agent"]')!);
    expect(document.querySelectorAll('[data-slot="fleet-card"]')).toHaveLength(0);
    expect(screen.getByText('没有符合条件的环境')).toBeTruthy();

    fireEvent.click(document.querySelector('[data-slot="fleet-empty-reset"]')!);
    expect(document.querySelector('[data-slot="fleet-filter-all"]')?.getAttribute('data-active')).toBe('true');
    expect(document.querySelectorAll('[data-slot="fleet-card"]')).toHaveLength(2);
  });

  it('外观深浅主题切换触发设置保存并维持状态（重挂载后仍保持选中态）', async () => {
    let persisted: AppSettings = {
      controlPolicy: 'ask',
      pluginPolicy: 'ask',
      theme: 'dark',
      skin: 'neutral',
      skinOverrides: {},
    };
    const setSettings = vi.fn(async (patch: Partial<AppSettings>) => {
      persisted = { ...persisted, ...patch };
      return persisted;
    });
    installMockEnvApi({
      settings: vi.fn(async () => ({ ...persisted })),
      setSettings,
    });
    await refreshPluginsAndSettings(false);

    const view = render(<GeneralPanel />);
    const darkRadio = () => document.querySelector('[data-slot="theme-option-dark"] [role="radio"]')!;
    const lightRadio = () => document.querySelector('[data-slot="theme-option-light"] [role="radio"]')!;

    expect(darkRadio().getAttribute('aria-checked')).toBe('true');

    fireEvent.click(lightRadio());
    await waitFor(() => {
      expect(setSettings).toHaveBeenCalledWith({ theme: 'light' });
      expect(lightRadio().getAttribute('aria-checked')).toBe('true');
      expect(document.documentElement.dataset.theme).toBe('light');
    });

    // 模拟离开设置页再重新挂载，浅色模式保持选中
    view.unmount();
    await refreshPluginsAndSettings(false);
    const view2 = render(<GeneralPanel />);
    expect(lightRadio().getAttribute('aria-checked')).toBe('true');
    expect(document.documentElement.dataset.theme).toBe('light');

    // 切回深色同样持久化生效
    fireEvent.click(darkRadio());
    await waitFor(() => {
      expect(setSettings).toHaveBeenLastCalledWith({ theme: 'dark' });
      expect(darkRadio().getAttribute('aria-checked')).toBe('true');
      expect(document.documentElement.dataset.theme).toBe('dark');
    });
    view2.unmount();
  });
});
