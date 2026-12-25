import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CommandBarCard } from '@/app/overlay-command-bar';
import { CreateEnvCard, EditEnvCard, OverlayCard } from '@/app/overlay-dialogs';
import { FormCard } from '@/app/overlay-form';
import { OverlayRoot } from '@/app/overlay-root';
import { hostEnvApi } from '@/lib/host-bridge';
import type { Environment, OverlayFormRequest, OverlayRequest } from '@shared/types';
import { installMockEnvApi } from './setup';

const REQUEST: OverlayFormRequest = {
  kind: 'form',
  title: '新建分组',
  submitLabel: '创建',
  source: '测试插件',
  fields: [
    { type: 'text', key: 'name', label: '分组名', required: true },
    { type: 'number', key: 'port', label: '端口', min: 0, max: 65535 },
    { type: 'switch', key: 'notify', label: '创建后通知', initial: true },
  ],
};

function makeEnv(overrides: Partial<Environment> = {}): Environment {
  return {
    id: 'shop-1',
    name: '店铺主号',
    storagePath: '/tmp/shop-1',
    createdBy: 'human',
    status: 'stopped',
    headed: true,
    order: 0,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    owner: 'none',
    activeSpaceId: 'person',
    spaces: [],
    ...overrides,
  };
}

describe('声明式表单', () => {
  beforeEach(() => {
    installMockEnvApi();
  });

  it('必填为空时拦下并按字段报错，不提交', async () => {
    render(<FormCard request={REQUEST} />);
    fireEvent.click(screen.getByRole('button', { name: '创建' }));
    expect(await screen.findByText('必填')).toBeTruthy();
    expect(hostEnvApi.resolveOverlay).not.toHaveBeenCalled();
  });

  it('提交按类型交值：number 是数字、空数字是空串、switch 与 checkbox 是布尔', async () => {
    render(
      <FormCard
        request={{
          ...REQUEST,
          fields: [
            ...REQUEST.fields,
            { type: 'checkbox', key: 'purgeData', label: '同时删除插件数据', description: '不可恢复', initial: false },
          ],
        }}
      />,
    );
    fireEvent.change(screen.getByLabelText('分组名'), { target: { value: '生产' } });
    fireEvent.click(screen.getByRole('checkbox', { name: '同时删除插件数据' }));
    fireEvent.click(screen.getByRole('button', { name: '创建' }));
    await waitFor(() =>
      expect(hostEnvApi.resolveOverlay).toHaveBeenCalledWith({
        name: '生产',
        port: '',
        notify: true,
        purgeData: true,
      }),
    );
  });

  it('带初始值的字段预填，提交时类型不丢', () => {
    render(
      <FormCard
        request={{
          kind: 'form',
          title: '重命名分组',
          fields: [
            { type: 'text', key: 'name', label: '名字', initial: '生产' },
            { type: 'number', key: 'port', label: '端口', initial: 8080 },
            {
              type: 'select',
              key: 'mode',
              label: '模式',
              initial: 'b',
              options: [
                { value: 'a', label: 'A' },
                { value: 'b', label: 'B' },
              ],
            },
            { type: 'switch', key: 'on', label: '开关', initial: true },
            { type: 'checkbox', key: 'confirm', label: '已知晓风险', initial: true },
          ],
        }}
      />,
    );
    expect((screen.getByLabelText('名字') as HTMLInputElement).value).toBe('生产');
    expect((screen.getByLabelText('端口') as HTMLInputElement).value).toBe('8080');
    expect(screen.getByText('B')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '确定' }));
    expect(hostEnvApi.resolveOverlay).toHaveBeenCalledWith({
      name: '生产',
      port: 8080,
      mode: 'b',
      on: true,
      confirm: true,
    });
  });

  it('取消回 null，并显示插件来源', () => {
    render(<FormCard request={REQUEST} />);
    expect(screen.getByText(/来自 测试插件/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(hostEnvApi.resolveOverlay).toHaveBeenCalledWith(null);
  });

  it('OverlayCard 具备固定底栏与可滚动主体，且 pending 期防重提交', async () => {
    let finishResolve!: () => void;
    const resolveOverlay = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finishResolve = resolve;
        }),
    );
    installMockEnvApi({ resolveOverlay });

    const { container } = render(
      <FormCard
        request={{
          kind: 'form',
          title: '长表单',
          fields: [{ type: 'text', key: 'title', label: '标题', initial: '初始' }],
        }}
      />,
    );

    const dialog = container.querySelector('dialog')!;
    const body = container.querySelector('[data-slot="overlay-card-body"]')!;
    const footer = container.querySelector('[data-slot="overlay-card-footer"]')!;
    expect(dialog.className).toContain('max-h-[calc(100vh-32px)]');
    expect(dialog.className).toContain('flex-col');
    expect(body.className).toContain('overflow-y-auto');
    expect(body.className).toContain('px-5');
    expect(footer.className).toContain('shrink-0');

    const submitBtn = screen.getByRole('button', { name: '确定' });
    fireEvent.click(submitBtn);
    fireEvent.click(submitBtn);
    expect(resolveOverlay).toHaveBeenCalledTimes(1);

    finishResolve();
    await waitFor(() => {
      expect((submitBtn as HTMLButtonElement).disabled).toBe(false);
    });
  });
});

describe('环境创建/编辑弹窗、OverlayRoot 键盘/脏守卫与命令栏脱敏', () => {
  beforeEach(() => {
    installMockEnvApi();
  });

  it('CreateEnvCard 与 EditEnvCard 限制名称 maxLength=40，编辑态清空代理传空串恢复直连', async () => {
    const mocks = installMockEnvApi();
    const { unmount } = render(<CreateEnvCard />);
    const newNameInput = screen.getByLabelText('环境名称') as HTMLInputElement;
    expect(newNameInput.maxLength).toBe(40);
    unmount();

    const env = makeEnv({ proxy: 'http://127.0.0.1:8899' });
    render(<EditEnvCard environment={env} />);
    const editNameInput = screen.getByLabelText('显示名') as HTMLInputElement;
    expect(editNameInput.maxLength).toBe(40);

    const proxyInput = screen.getByLabelText('代理');
    fireEvent.change(proxyInput, { target: { value: '' } });
    expect(screen.getByText('保存后将清空代理并恢复直连。')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => {
      expect(mocks.api.update).toHaveBeenCalledWith('shop-1', expect.objectContaining({ name: '店铺主号', proxy: '' }));
    });
  });

  it('OverlayRoot：IME 与 Select 展开时不响应 Escape；脏表单拦截误关；Tab 陷阱放行 body portal', async () => {
    let listener: ((req: OverlayRequest | null) => void) | undefined;
    const resolveOverlay = vi.fn(async () => {});
    installMockEnvApi({
      getOverlayState: vi.fn(async () => REQUEST),
      onOverlayState: vi.fn((cb) => {
        listener = cb;
        return () => {
          listener = undefined;
        };
      }),
      resolveOverlay,
    });

    render(<OverlayRoot />);
    await screen.findByText('新建分组');
    expect(listener).toBeDefined();

    // 1. IME 组合态 Escape 不关闭
    const imeEsc = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    Object.defineProperty(imeEsc, 'isComposing', { value: true });
    window.dispatchEvent(imeEsc);
    expect(resolveOverlay).not.toHaveBeenCalled();

    // 2. Select 弹出层打开时 Escape 交还 Select 处理，不关闭弹窗
    const fakeSelectPopup = document.createElement('div');
    fakeSelectPopup.setAttribute('data-slot', 'select-content');
    fakeSelectPopup.setAttribute('data-open', '');
    document.body.appendChild(fakeSelectPopup);
    try {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      expect(resolveOverlay).not.toHaveBeenCalled();
    } finally {
      fakeSelectPopup.remove();
    }

    // 3. 脏表单防误关：修改字段后按 Escape 仅显示二次确认条，二次确认才真正关闭
    fireEvent.change(screen.getByLabelText('分组名'), { target: { value: '未保存草稿' } });
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    expect(resolveOverlay).not.toHaveBeenCalled();
    expect(await screen.findByText(/表单有未保存更改/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '继续编辑' }));
    expect(screen.queryByText(/表单有未保存更改/)).toBeNull();

    // 4. 容器级 Tab 陷阱：末项 Tab 回到首项；焦点位于 body portal 时放行不拦截
    const submitBtn = screen.getByRole('button', { name: '创建' });
    submitBtn.focus();
    const tabEv = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
    window.dispatchEvent(tabEv);
    expect(tabEv.defaultPrevented).toBe(true);
    expect(document.activeElement?.getAttribute('aria-label')).toBe('关闭弹窗');

    const portalBtn = document.createElement('button');
    portalBtn.textContent = 'portal-option';
    document.body.appendChild(portalBtn);
    try {
      portalBtn.focus();
      const portalTab = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
      window.dispatchEvent(portalTab);
      expect(portalTab.defaultPrevented).toBe(false);
    } finally {
      portalBtn.remove();
    }

    // 5. 再次触发关闭并点击「放弃更改」才调用 resolveOverlay(null)
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    fireEvent.click(await screen.findByRole('button', { name: '放弃更改' }));
    expect(resolveOverlay).toHaveBeenCalledWith(null);
  });

  it('CommandBarCard 脱敏代理凭据（绝不匹配或展示明文密码），且忽略 IME 回车', async () => {
    const start = vi.fn(async (id: string) => makeEnv({ id, status: 'running' }));
    const select = vi.fn(async () => {});
    installMockEnvApi({
      list: vi.fn(async () => [
        makeEnv({
          id: 'tokyo',
          name: '东京节点',
          proxy: 'http://alice:SuperSecretPass99@jp.proxy.local:8899',
        }),
      ]),
      start,
      select,
    });

    render(<CommandBarCard />);
    await screen.findByText('东京节点');

    // 副标题只显示脱敏后的 host:port，绝不露出密码
    expect(screen.getByText(/jp\.proxy\.local:8899/)).toBeTruthy();
    expect(document.body.textContent).not.toContain('SuperSecretPass99');
    expect(document.body.textContent).not.toContain('alice');

    const input = screen.getByPlaceholderText(/搜索环境/);
    // 输入明文密码不应命中任何环境
    fireEvent.change(input, { target: { value: 'SuperSecretPass99' } });
    expect(screen.getByText('没有匹配的命令')).toBeTruthy();

    // 输入脱敏后的代理主机可以正常命中
    fireEvent.change(input, { target: { value: 'jp.proxy.local' } });
    expect(screen.getByText('东京节点')).toBeTruthy();

    // IME 组合态回车不触发执行
    fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 });
    expect(select).not.toHaveBeenCalled();
  });

  it('OverlayCard 自动通过 useId 绑定 aria-labelledby 与 aria-describedby (B-06)', () => {
    render(
      <OverlayCard title="无障碍标题" description="无障碍说明文字" onClose={vi.fn()}>
        <p>正文</p>
      </OverlayCard>,
    );

    const dialog = screen.getByRole('dialog');
    const labelledBy = dialog.getAttribute('aria-labelledby');
    const describedBy = dialog.getAttribute('aria-describedby');
    expect(labelledBy).toBeTruthy();
    expect(describedBy).toBeTruthy();
    expect(document.getElementById(labelledBy!)?.textContent).toBe('无障碍标题');
    expect(document.getElementById(describedBy!)?.textContent).toBe('无障碍说明文字');
  });

  it('CommandBarCard 加载期不闪「没有匹配的命令」，加载失败显错误条且执行期防重入 (B-10)', async () => {
    let resolveList!: (value: Environment[]) => void;
    const listPromise = new Promise<Environment[]>((resolve) => {
      resolveList = resolve;
    });
    let resolveSelect!: () => void;
    const select = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveSelect = resolve;
        }),
    );
    installMockEnvApi({
      list: vi.fn(() => listPromise),
      select,
    });

    render(<CommandBarCard initialQuery="alpha-env" />);
    expect(screen.queryByText('没有匹配的命令')).toBeNull();
    expect(screen.getByText('正在加载命令…')).toBeTruthy();

    resolveList([makeEnv({ id: 'alpha-env', name: 'Alpha 环境', status: 'running' })]);
    const itemBtn = (await screen.findByText('Alpha 环境')).closest('button')!;

    // 连续点击两次只触发一次 select
    fireEvent.click(itemBtn);
    fireEvent.click(itemBtn);
    expect(select).toHaveBeenCalledTimes(1);
    resolveSelect();

    // 加载失败场景
    installMockEnvApi({
      list: vi.fn(async () => {
        throw new Error('LIST_BOOM');
      }),
    });
    render(<CommandBarCard initialQuery="nonexistent-xyz" />);
    const errEl = await screen.findByText(/LIST_BOOM/);
    expect(errEl.closest('[data-slot="command-bar-load-error"]')).not.toBeNull();
  });
});
