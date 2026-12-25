import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { OverlayRoot } from '@/app/overlay-root';
import { ConfirmCard, CreateEnvCard, EditEnvCard } from '@/app/overlay-dialogs';
import type { Environment } from '../../src/shared/types/environment.ts';
import type { OverlayRequest } from '../../src/shared/types/ui.ts';

const mockApi = {
  getOverlayState: vi.fn<() => Promise<OverlayRequest | null>>(),
  onOverlayState: vi.fn<(cb: (next: OverlayRequest | null) => void) => () => void>(),
  resolveOverlay: vi.fn<(result: unknown) => Promise<void>>(),
  resolvePluginApproval: vi.fn<(nonce: string, approved: boolean) => Promise<void>>(),
  groups: vi.fn<() => Promise<[]>>(),
  list: vi.fn<() => Promise<Environment[]>>(),
  create: vi.fn(),
  update: vi.fn(),
};

vi.mock('@/lib/host-bridge', () => ({
  hostEnvApi: {
    getOverlayState: () => mockApi.getOverlayState(),
    onOverlayState: (cb: (next: OverlayRequest | null) => void) => mockApi.onOverlayState(cb),
    resolveOverlay: (result: unknown) => mockApi.resolveOverlay(result),
    resolvePluginApproval: (nonce: string, approved: boolean) => mockApi.resolvePluginApproval(nonce, approved),
    groups: () => mockApi.groups(),
    list: () => mockApi.list(),
    create: (input: unknown) => mockApi.create(input),
    update: (id: string, patch: unknown) => mockApi.update(id, patch),
  },
}));

vi.mock('@/lib/theme', () => ({
  useStandaloneThemeSync: () => undefined,
}));

function makeEnv(overrides: Partial<Environment> = {}): Environment {
  const now = new Date().toISOString();
  return {
    id: 'env-1',
    name: '测试环境',
    status: 'stopped',
    storagePath: '',
    proxy: 'http://127.0.0.1:8080',
    hasProxyCredentials: true,
    createdBy: 'human',
    headed: true,
    owner: 'human',
    order: 0,
    activeSpaceId: 'person',
    spaces: [],
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

describe('Wave Δ-0 OverlayCard 滚动与代理内联校验', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockApi.getOverlayState.mockResolvedValue({
      kind: 'confirm',
      title: '确认操作',
      description: '超长确认文本'.repeat(120),
    });
    mockApi.onOverlayState.mockReturnValue(() => undefined);
    mockApi.resolveOverlay.mockResolvedValue(undefined);
    mockApi.groups.mockResolvedValue([]);
    mockApi.list.mockResolvedValue([]);
  });

  afterEach(() => {
    cleanup();
  });

  it('OverlayRoot 外层带 overflow-y-auto 且移除 sm:justify-center，ConfirmCard 长描述放入可滚动 body 槽', async () => {
    const { container } = render(React.createElement(OverlayRoot));
    await waitFor(() => expect(screen.getByText('确认操作')).toBeTruthy());
    const root = container.querySelector('[data-slot="overlay-root"]');
    expect(root?.className).toContain('overflow-y-auto');
    expect(root?.className).toContain('justify-start');
    expect(root?.className).not.toContain('sm:justify-center');
    const frame = container.querySelector('[data-slot="overlay-scroll-frame"]');
    expect(frame?.className).toContain('my-auto');
    const body = container.querySelector('[data-slot="overlay-card-body"]');
    expect(body?.textContent).toContain('超长确认文本');
    expect(body?.className).toContain('overflow-y-auto');
  });

  it('ConfirmCard 独立渲染时描述进入可滚动槽且按钮可达', () => {
    const { container } = render(
      React.createElement(ConfirmCard, {
        title: '高危确认',
        description: '详细说明\n第二行',
        confirmLabel: '确认执行',
        destructive: true,
      }),
    );
    const body = container.querySelector('[data-slot="overlay-card-body"]');
    expect(body?.textContent).toContain('第二行');
    const confirmBtn = screen.getByRole('button', { name: '确认执行' });
    fireEvent.click(confirmBtn);
    expect(mockApi.resolveOverlay).toHaveBeenCalledWith(true);
  });

  it('CreateEnvCard 对非法代理展示内联错误并禁用提交，输入凭据时提示只写不回显', () => {
    render(React.createElement(CreateEnvCard));
    fireEvent.change(screen.getByLabelText('环境名称'), { target: { value: 'Demo Env' } });
    fireEvent.change(screen.getByLabelText('代理'), { target: { value: '127.0.0.1:8080' } });
    expect(screen.getByText(/缺少协议前缀/)).toBeTruthy();
    expect((screen.getByRole('button', { name: '创建' }) as HTMLButtonElement).disabled).toBe(true);

    fireEvent.change(screen.getByLabelText('代理'), { target: { value: 'http://user:[REDACTED]@127.0.0.1:8080' } });
    expect(screen.getByText(/脱敏、不再回显/)).toBeTruthy();
    expect((screen.getByRole('button', { name: '创建' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('EditEnvCard 展示原凭据保留提示、归一化等价不误清凭据，且支持显式清除代理与凭据', async () => {
    mockApi.update.mockResolvedValue(makeEnv({ name: '改名后' }));
    render(React.createElement(EditEnvCard, { environment: makeEnv() }));
    expect(screen.getByText(/不修改此输入框将保留原凭据/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText('显示名'), { target: { value: '改名后' } });
    // 误加尾斜杠 / 大写协议应被视为等价而不提交 proxy 清空原凭据
    fireEvent.change(screen.getByLabelText('代理'), { target: { value: 'HTTP://127.0.0.1:8080/' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(mockApi.update).toHaveBeenCalledTimes(1));
    expect(mockApi.update).toHaveBeenCalledWith('env-1', {
      name: '改名后',
      startUrl: '',
      headed: true,
    });
    fireEvent.click(screen.getByRole('button', { name: '清除代理与凭据' }));
    expect((screen.getByLabelText('代理') as HTMLInputElement).value).toBe('');
    expect(screen.getByText(/保存后将清空代理并恢复直连/)).toBeTruthy();
  });

  it('EditEnvCard 历史无 scheme 旧代理未修改时不禁用保存', async () => {
    mockApi.update.mockResolvedValue(makeEnv({ name: '旧代理改名', proxy: 'legacy.proxy:8080' }));
    render(
      React.createElement(EditEnvCard, {
        environment: makeEnv({ proxy: 'legacy.proxy:8080', hasProxyCredentials: false }),
      }),
    );
    fireEvent.change(screen.getByLabelText('显示名'), { target: { value: '旧代理改名' } });
    const saveBtn = screen.getByRole('button', { name: '保存' }) as HTMLButtonElement;
    expect(saveBtn.disabled).toBe(false);
    fireEvent.click(saveBtn);
    await waitFor(() =>
      expect(mockApi.update).toHaveBeenCalledWith('env-1', { name: '旧代理改名', startUrl: '', headed: true }),
    );
  });

  it('EditEnvCard 同主机轮换输入新凭据 http://u:newpass@127.0.0.1:8080 保存时，必须提交含新凭据的 patch.proxy 且提示互斥', async () => {
    const rotated = 'http://u:newpass@127.0.0.1:8080';
    mockApi.update.mockResolvedValue(makeEnv({ proxy: 'http://127.0.0.1:8080', hasProxyCredentials: true }));
    render(React.createElement(EditEnvCard, { environment: makeEnv() }));
    expect(screen.getByText(/不修改此输入框将保留原凭据/)).toBeTruthy();

    fireEvent.change(screen.getByLabelText('代理'), { target: { value: rotated } });
    expect(screen.getByText(/保存后将覆盖原凭据/)).toBeTruthy();
    expect(screen.queryByText(/不修改此输入框将保留原凭据/)).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(mockApi.update).toHaveBeenCalledTimes(1));
    expect(mockApi.update).toHaveBeenCalledWith('env-1', {
      name: '测试环境',
      proxy: rotated,
      startUrl: '',
      headed: true,
    });
  });
});
