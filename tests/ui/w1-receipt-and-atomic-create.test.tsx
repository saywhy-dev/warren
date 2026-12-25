import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { toast } from 'sonner';
import { App } from '@/app/App';
import { CreateEnvCard } from '@/app/overlay-dialogs';
import { GeneralPanel } from '@/features/settings/general-panel';
import { MemoryPanel } from '@/features/settings/memory-panel';
import { MemoryPolicyForm } from '@/features/settings/memory-policy-form';
import { formatUiError } from '@/lib/labels';
import { environmentActions, refreshEnvironments } from '@/state/environment-store';
import { pluginActions, refreshPluginsAndSettings } from '@/state/plugin-store';
import type { Environment, Group } from '@shared/types';
import { installControllableMethod } from './helpers/controllable-bridge';
import { installMockEnvApi } from './setup';

function makeRunningEnv(): Environment {
  const now = '2026-12-25T06:00:00.000Z';
  const tabs = [
    {
      id: 'tab-1',
      shortRef: 't1',
      space: 'person' as const,
      title: '首页',
      url: 'https://a.example/',
      loading: false,
      audible: false,
      muted: false,
      documentVersion: 1,
      createdAt: now,
    },
    {
      id: 'tab-2',
      shortRef: 't2',
      space: 'person' as const,
      title: '后台页',
      url: 'https://b.example/',
      loading: false,
      audible: false,
      muted: false,
      documentVersion: 3,
      createdAt: now,
    },
  ];
  return {
    id: 'env-reload',
    name: '重载测试',
    storagePath: '/tmp/env-reload',
    createdBy: 'human',
    status: 'running',
    headed: true,
    order: 0,
    owner: 'none',
    activeSpaceId: 'person',
    activeTabId: 'tab-1',
    tabs,
    spaces: [
      {
        id: 'person',
        label: '我的空间',
        owner: 'none',
        tabs,
        activeTabId: 'tab-1',
      },
      {
        id: 'agent',
        label: 'Agent 空间',
        owner: 'none',
        tabs: [],
      },
    ],
    createdAt: now,
    updatedAt: now,
  };
}

describe('W1 F08/F09: 原子分组创建、回执失败传播与按标签直刷', () => {
  beforeEach(() => {
    installMockEnvApi();
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('F09: GeneralPanel 配色 JSON 导入失败 → 成功提示 0 次、错误提示 1 次、草稿保留且皮肤回滚', async () => {
    const successSpy = vi.spyOn(toast, 'success');
    const warningSpy = vi.spyOn(toast, 'warning');
    const errorSpy = vi.spyOn(toast, 'error');

    installMockEnvApi({
      settings: vi.fn(async () => ({
        controlPolicy: 'ask' as const,
        pluginPolicy: 'ask' as const,
        theme: 'dark' as const,
        skin: 'neutral',
        skinOverrides: { dark: { accent: '#123456' } },
      })),
    });
    await refreshPluginsAndSettings(false);
    const committedAccent = document.documentElement.style.getPropertyValue('--accent-seed');
    expect(committedAccent).toBe('#123456');

    const ctrl = installControllableMethod('setSettings');
    try {
      render(<GeneralPanel />);
      fireEvent.click(document.querySelector('[data-slot="skin-customizer-toggle"]')!);
      const accentInput = screen.getByLabelText('强调色色值') as HTMLInputElement;
      fireEvent.change(accentInput, { target: { value: '#ff00aa' } });
      expect(document.documentElement.style.getPropertyValue('--accent-seed')).toBe('#ff00aa');

      const draft = '{"dark":{"accent":"#22c55e"}}';
      const textarea = screen.getByPlaceholderText(/#22c55e/) as HTMLTextAreaElement;
      fireEvent.change(textarea, { target: { value: draft } });

      fireEvent.click(screen.getByRole('button', { name: '应用 JSON' }));
      expect(ctrl.calls).toHaveLength(1);

      await act(async () => {
        ctrl.reject(0, new Error('DISK_FULL: 写入设置失败'));
      });

      await waitFor(() => {
        expect(errorSpy).toHaveBeenCalledTimes(1);
      });
      expect(successSpy).toHaveBeenCalledTimes(0);
      expect(warningSpy).toHaveBeenCalledTimes(0);
      expect(textarea.value).toBe(draft);
      expect(document.documentElement.style.getPropertyValue('--accent-seed')).toBe('#123456');
    } finally {
      ctrl.restore();
    }
  });

  it('F09: GeneralPanel 恢复默认色板失败 → 成功提示 0 次、错误提示 1 次、草稿不清空且主题回滚', async () => {
    const successSpy = vi.spyOn(toast, 'success');
    const errorSpy = vi.spyOn(toast, 'error');

    installMockEnvApi({
      settings: vi.fn(async () => ({
        controlPolicy: 'ask' as const,
        pluginPolicy: 'ask' as const,
        theme: 'dark' as const,
        skin: 'neutral',
        skinOverrides: { dark: { accent: '#654321' } },
      })),
    });
    await refreshPluginsAndSettings(false);

    const ctrl = installControllableMethod('setSettings');
    try {
      render(<GeneralPanel />);
      fireEvent.click(document.querySelector('[data-slot="skin-customizer-toggle"]')!);
      const draft = '{"dark":{"accent":"#abcdef"}}';
      const textarea = screen.getByPlaceholderText(/#22c55e/) as HTMLTextAreaElement;
      fireEvent.change(textarea, { target: { value: draft } });

      fireEvent.click(screen.getByRole('button', { name: '恢复默认色板' }));
      expect(ctrl.calls).toHaveLength(1);

      await act(async () => {
        ctrl.reject(0, new Error('SQLITE_BUSY'));
      });

      await waitFor(() => {
        expect(errorSpy).toHaveBeenCalledTimes(1);
      });
      expect(successSpy).toHaveBeenCalledTimes(0);
      expect(textarea.value).toBe(draft);
      expect(document.documentElement.style.getPropertyValue('--accent-seed')).toBe('#654321');
    } finally {
      ctrl.restore();
    }
  });

  it('F09: GeneralPanel 取色器防抖保存失败 → 立即回滚到最近一次已落盘色值且成功提示 0 次', async () => {
    const successSpy = vi.spyOn(toast, 'success');
    const errorSpy = vi.spyOn(toast, 'error');

    installMockEnvApi({
      settings: vi.fn(async () => ({
        controlPolicy: 'ask' as const,
        pluginPolicy: 'ask' as const,
        theme: 'dark' as const,
        skin: 'neutral',
        skinOverrides: { dark: { accent: '#1111aa' } },
      })),
    });
    await refreshPluginsAndSettings(false);

    const ctrl = installControllableMethod('setSettings');
    try {
      render(<GeneralPanel />);
      fireEvent.click(document.querySelector('[data-slot="skin-customizer-toggle"]')!);
      const accentInput = screen.getByLabelText('强调色色值') as HTMLInputElement;

      vi.useFakeTimers();
      fireEvent.change(accentInput, { target: { value: '#ff00aa' } });
      expect(document.documentElement.style.getPropertyValue('--accent-seed')).toBe('#ff00aa');

      await act(async () => {
        vi.advanceTimersByTime(320);
      });
      expect(ctrl.calls).toHaveLength(1);

      await act(async () => {
        ctrl.reject(0, new Error('WRITE_DENIED'));
      });
      expect(errorSpy).toHaveBeenCalledTimes(1);
      expect(successSpy).toHaveBeenCalledTimes(0);
      expect(document.documentElement.style.getPropertyValue('--accent-seed')).toBe('#1111aa');
    } finally {
      ctrl.restore();
      vi.useRealTimers();
    }
  });

  it('F09: GeneralPanel 卸载前防抖落盘失败 → 回滚乐观 DOM 色值至已提交色值', async () => {
    installMockEnvApi({
      settings: vi.fn(async () => ({
        controlPolicy: 'ask' as const,
        pluginPolicy: 'ask' as const,
        theme: 'dark' as const,
        skin: 'neutral',
        skinOverrides: { dark: { accent: '#334455' } },
      })),
    });
    await refreshPluginsAndSettings(false);

    const ctrl = installControllableMethod('setSettings');
    try {
      const { unmount } = render(<GeneralPanel />);
      fireEvent.click(document.querySelector('[data-slot="skin-customizer-toggle"]')!);
      const accentInput = screen.getByLabelText('强调色色值') as HTMLInputElement;
      fireEvent.change(accentInput, { target: { value: '#ee1166' } });
      expect(document.documentElement.style.getPropertyValue('--accent-seed')).toBe('#ee1166');

      unmount();
      expect(ctrl.calls).toHaveLength(1);
      await act(async () => {
        ctrl.reject(0, new Error('UNMOUNT_SAVE_FAILED'));
      });
      await waitFor(() => {
        expect(document.documentElement.style.getPropertyValue('--accent-seed')).toBe('#334455');
      });
    } finally {
      ctrl.restore();
    }
  });

  it('F09: MemoryPanel 保存失败显式返回失败回执且单次错误提示、零成功提示', async () => {
    const errorSpy = vi.spyOn(toast, 'error');
    const successSpy = vi.spyOn(toast, 'success');
    installMockEnvApi({
      settings: vi.fn(async () => ({
        controlPolicy: 'ask' as const,
        pluginPolicy: 'ask' as const,
        memorySoftLimitMb: 3072,
        maxRunning: 4,
        idleHibernateMinutes: 5,
        tabSleepMinutes: 10,
        lazyRestoreTabs: true,
        throttleBackgroundTabs: true,
        lruEvictAction: 'hibernate' as const,
      })),
      setSettings: vi.fn(async () => {
        throw new Error('SQLITE_READONLY');
      }),
    });
    await refreshPluginsAndSettings(false);

    render(<MemoryPanel active={false} />);
    fireEvent.click(document.querySelector('[data-slot="memory-reset-default"]')!);
    await waitFor(() => {
      expect(errorSpy).toHaveBeenCalledTimes(1);
    });
    expect(successSpy).toHaveBeenCalledTimes(0);
  });

  it('F09: environmentActions/pluginActions 返回布尔回执；MemoryPolicyForm 对失败 onSave 零成功提示且不抛未捕获异常', async () => {
    const errorSpy = vi.spyOn(toast, 'error');
    const successSpy = vi.spyOn(toast, 'success');
    installMockEnvApi({
      start: vi.fn(async () => {
        throw new Error('BOOM');
      }),
      stop: vi.fn(async () => {}),
      pluginRun: vi.fn(async () => {
        throw new Error('PLUGIN_FAIL');
      }),
    });

    expect(await environmentActions.start('env-1')).toBe(false);
    expect(await environmentActions.stop('env-1')).toBe(true);
    expect(await pluginActions.runAction('p', 'cmd', 'env-1')).toBe(false);
    expect(errorSpy).toHaveBeenCalledTimes(2);

    const onSaveReject = vi.fn(async () => {
      throw new Error('MEMORY_REJECT');
    });
    render(
      <MemoryPolicyForm
        settings={{
          controlPolicy: 'ask',
          pluginPolicy: 'ask',
          memorySoftLimitMb: 3072,
          maxRunning: 4,
          idleHibernateMinutes: 5,
          tabSleepMinutes: 10,
          lazyRestoreTabs: true,
          throttleBackgroundTabs: true,
          lruEvictAction: 'hibernate',
        }}
        onSave={onSaveReject}
      />,
    );
    fireEvent.click(document.querySelector('[data-slot="memory-reset-default"]')!);
    await waitFor(() => {
      expect(onSaveReject).toHaveBeenCalledTimes(1);
      expect(errorSpy).toHaveBeenCalledTimes(3);
    });
    expect(successSpy).toHaveBeenCalledTimes(0);
  });

  it('F08: CreateEnvCard 单次带 groupId+operationId 创建；删分组失败保留全部草稿并在改选不分组后以原 ID 成功', async () => {
    const groupList: Group[] = [
      { id: 'grp-old', name: '将删分组', order: 0, collapsed: false, createdAt: 'x', updatedAt: 'x' },
    ];
    const groupsFn = vi.fn(async () => [...groupList]);
    const mocks = installMockEnvApi({
      groups: groupsFn,
    });
    const createCtrl = installControllableMethod('create');

    try {
      render(<CreateEnvCard initialGroupId="grp-old" />);
      await waitFor(() => expect(groupsFn).toHaveBeenCalledTimes(1));

      fireEvent.change(screen.getByLabelText('环境名称'), { target: { value: '分组测试' } });
      fireEvent.change(screen.getByLabelText('环境 ID（唯一标识）'), { target: { value: 'groupcase' } });
      fireEvent.change(screen.getByLabelText('代理'), { target: { value: 'http://127.0.0.1:8899' } });
      fireEvent.change(screen.getByLabelText('启动 URL'), { target: { value: 'http://127.0.0.1:9000/start' } });

      fireEvent.click(screen.getByRole('button', { name: '创建' }));
      expect(createCtrl.calls).toHaveLength(1);
      const firstInput = createCtrl.calls[0]!.args[0];
      expect(firstInput.id).toBe('groupcase');
      expect(firstInput.groupId).toBe('grp-old');
      expect(typeof firstInput.operationId).toBe('string');
      expect(firstInput.operationId!.length).toBeGreaterThan(0);
      expect(mocks.api.moveToGroup).not.toHaveBeenCalled();

      // 模拟真实 Electron ipcRenderer.invoke 剥离 .code 属性后的错误包装串
      groupList.length = 0;
      const wrappedError = new Error(
        "Error invoking remote method 'env:create': Error: GROUP_NOT_FOUND: unknown group grp-old",
      );
      expect(formatUiError(wrappedError)).toBe('所选分组不存在或已被删除，请重新选择');
      await act(async () => {
        createCtrl.reject(0, wrappedError);
      });

      await waitFor(() => {
        expect(screen.getByRole('alert').textContent).toContain('已被删除');
        expect(groupsFn).toHaveBeenCalledTimes(2);
      });
      expect(mocks.api.resolveOverlay).not.toHaveBeenCalled();
      expect((screen.getByLabelText('环境名称') as HTMLInputElement).value).toBe('分组测试');
      expect((screen.getByLabelText('环境 ID（唯一标识）') as HTMLInputElement).value).toBe('groupcase');
      expect((screen.getByLabelText('代理') as HTMLInputElement).value).toBe('http://127.0.0.1:8899');
      expect((screen.getByLabelText('启动 URL') as HTMLInputElement).value).toBe('http://127.0.0.1:9000/start');

      // 改选不分组后以原 ID 再次提交一次成功
      fireEvent.click(screen.getByRole('button', { name: '改选不分组' }));
      fireEvent.click(screen.getByRole('button', { name: '创建' }));
      expect(createCtrl.calls).toHaveLength(2);
      const secondInput = createCtrl.calls[1]!.args[0];
      expect(secondInput.id).toBe('groupcase');
      expect(secondInput.groupId).toBeUndefined();
      expect(secondInput.operationId).not.toBe(firstInput.operationId);

      const createdEnv = {
        id: 'groupcase',
        name: '分组测试',
        storagePath: '/tmp/groupcase',
        createdBy: 'human' as const,
        status: 'stopped' as const,
        headed: true,
        order: 0,
        owner: 'none' as const,
        activeSpaceId: 'person' as const,
        spaces: [],
        createdAt: 'x',
        updatedAt: 'x',
      };
      await act(async () => {
        createCtrl.resolve(1, createdEnv);
      });
      await waitFor(() => {
        expect(mocks.api.resolveOverlay).toHaveBeenCalledWith(createdEnv);
      });
      expect(mocks.api.moveToGroup).not.toHaveBeenCalled();
    } finally {
      createCtrl.restore();
    }
  });

  it('F09: App 标签右键普通刷新与强刷均直调 tabReload 不切激活标签，失败弹错误 Toast', async () => {
    const errorSpy = vi.spyOn(toast, 'error');
    const runningEnv = makeRunningEnv();
    const popupMenu = vi.fn().mockResolvedValueOnce('reload').mockResolvedValueOnce('hard-reload');
    const mocks = installMockEnvApi({
      list: vi.fn(async () => [runningEnv]),
      selected: vi.fn(async () => runningEnv.id),
      popupMenu,
    });
    const reloadCtrl = installControllableMethod('tabReload');
    const selectCtrl = installControllableMethod('tabSelect');

    try {
      await refreshEnvironments();
      render(<App />);
      const bgTab = await screen.findByText('后台页');

      // 1) 普通刷新后台标签：直接走 tabReload，不切标签、不调 humanNavigate，失败弹错误 Toast
      fireEvent.contextMenu(bgTab);
      await waitFor(() => expect(reloadCtrl.calls).toHaveLength(1));
      expect(reloadCtrl.calls[0]!.args).toEqual(['env-reload', 'person', 'tab-2', { expectedDocumentVersion: 3 }]);
      expect(selectCtrl.calls).toHaveLength(0);
      expect(mocks.api.humanNavigate).not.toHaveBeenCalled();

      await act(async () => {
        reloadCtrl.reject(0, new Error('TAB_NOT_FOUND: tab not found: tab-2'));
      });
      await waitFor(() => expect(errorSpy).toHaveBeenCalledTimes(1));
      expect(mocks.api.humanNavigate).not.toHaveBeenCalled();

      // 2) 强制刷新后台标签：原位直调 tabReload({ hard: true, expectedDocumentVersion: 3 })，不切标签、不调 humanNavigate
      fireEvent.contextMenu(bgTab);
      await waitFor(() => expect(reloadCtrl.calls).toHaveLength(2));
      expect(reloadCtrl.calls[1]!.args).toEqual([
        'env-reload',
        'person',
        'tab-2',
        { hard: true, expectedDocumentVersion: 3 },
      ]);
      expect(selectCtrl.calls).toHaveLength(0);
      await act(async () => {
        reloadCtrl.reject(1, new Error('TAB_NOT_FOUND: tab not found: tab-2'));
      });
      await waitFor(() => expect(errorSpy).toHaveBeenCalledTimes(2));
      expect(mocks.api.humanNavigate).not.toHaveBeenCalled();
    } finally {
      reloadCtrl.restore();
      selectCtrl.restore();
    }
  });
});
