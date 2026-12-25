import * as React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { PLUGIN_UI } from '@/lib/plugin-ui';
import { createWhistleUiContext } from '../../plugins/whistle/ui/shared.js';

function createMockApp(options?: {
  rpcImpl?: (method: string, params?: Record<string, unknown>) => Promise<unknown>;
  openForm?: () => Promise<Record<string, unknown> | null>;
}) {
  const rpcCall = vi.fn(options?.rpcImpl ?? (async () => ({ ok: true, ruleLine: 'pattern -> mock' })));
  const notify = vi.fn();
  const openForm = vi.fn(options?.openForm ?? (async () => null));
  const app = {
    h: React.createElement,
    React,
    ui: PLUGIN_UI,
    rpc: { call: rpcCall },
    shell: {
      notify,
      openForm,
      openTab: vi.fn(async () => {}),
      highlight: vi.fn(async () => {}),
    },
    useSignal: vi.fn(),
  };
  return { app, rpcCall, notify, openForm };
}

describe('whistle ui shared 行为锁单测', () => {
  it('锁定 loopbackPortOf、findBoundInstance、BIND_NONE 与 activeIntentGroups', () => {
    const { app } = createMockApp();
    const ctx = createWhistleUiContext(app);

    expect(ctx.BIND_NONE).toBe('none');
    expect(ctx.loopbackPortOf('http://127.0.0.1:8901')).toBe(8901);
    expect(ctx.loopbackPortOf('http://localhost:8902/')).toBe(8902);
    expect(ctx.loopbackPortOf('http://10.0.0.1:8901')).toBeUndefined();
    expect(ctx.loopbackPortOf('not-a-url')).toBeUndefined();
    expect(ctx.loopbackPortOf('')).toBeUndefined();

    const instances = [
      { storage: 'dev', port: 8901, environmentId: 'env-a', alive: true },
      { storage: 'qa', port: 8902, environmentId: 'env-b', alive: false },
    ];
    const environments = [
      { id: 'env-a', name: 'A', proxy: 'http://127.0.0.1:8901' },
      { id: 'env-c', name: 'C', proxy: '' },
    ];
    expect(ctx.findBoundInstance(instances, environments, 'env-a')?.storage).toBe('dev');
    expect(ctx.findBoundInstance(instances, environments, 'env-c')).toBeNull();
    expect(ctx.findBoundInstance(instances, environments, 'env-b')?.storage).toBe('qa');
    expect(ctx.findBoundInstance(instances, environments, '')).toBeNull();

    expect(ctx.suggestPatternFromUrl('https://api.foo.test/v2/items?x=1')).toBe('https://api.foo.test/api/');
    expect(ctx.suggestHostFromUrl('https://app.foo.test/page')).toBe('app.foo.test/static/');
    expect(ctx.countRuleLines('# comment\n\na.com b.com\n  # c\nd.com e.com')).toBe(2);
    expect(
      ctx.activeIntentGroups([
        { name: 'default', selected: true, data: 'a b' },
        { name: 'warren-mock', selected: false, data: 'x y' },
        { name: 'warren-fault', selected: false, data: '   ' },
      ]),
    ).toHaveLength(1);
  });

  it('锁定 createDirtyGuard 与 DirtyGuardDialog 拦截/继续/放弃流程', async () => {
    const { app } = createMockApp();
    const ctx = createWhistleUiContext(app);
    const guard = ctx.createDirtyGuard('草稿未保存');
    const action = vi.fn();

    render(React.createElement(ctx.DirtyGuardDialog, { guard }));
    guard.setDirty(true);
    expect(guard.run(action)).toBe(false);
    expect(action).not.toHaveBeenCalled();

    expect(await screen.findByText('放弃未保存的修改？')).toBeTruthy();
    expect(screen.getByText('草稿未保存')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '继续编辑' }));
    await waitFor(() => expect(guard.getPending()).toBeNull());
    expect(guard.isDirty()).toBe(true);
    expect(action).not.toHaveBeenCalled();

    expect(guard.run(action)).toBe(false);
    fireEvent.click(await screen.findByRole('button', { name: '放弃修改' }));
    await waitFor(() => expect(action).toHaveBeenCalledTimes(1));
    expect(guard.isDirty()).toBe(false);
  });

  it('锁定 QuickMockForm 校验空 pattern 禁用及 JSON/纯文本提交', async () => {
    const onDone = vi.fn();
    const { app, rpcCall, notify } = createMockApp({
      rpcImpl: async () => ({ ruleLine: 'https://api.example.com/v1/user mock://ok' }),
    });
    const ctx = createWhistleUiContext(app);

    render(
      React.createElement(ctx.QuickMockForm, {
        storage: 'dev',
        defaultUrl: 'https://api.example.com/orders',
        onDone,
      }),
    );

    const patternInput = screen.getByPlaceholderText('https://api.example.com/v1/user');
    const submitBtn = screen.getByRole('button', { name: '应用 Mock' });
    fireEvent.change(patternInput, { target: { value: '   ' } });
    expect((submitBtn as HTMLButtonElement).disabled).toBe(true);

    fireEvent.change(patternInput, { target: { value: 'https://api.example.com/v1/mock' } });
    expect((submitBtn as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(submitBtn);

    await waitFor(() => expect(rpcCall).toHaveBeenCalledTimes(1));
    expect(rpcCall).toHaveBeenCalledWith('quickMock', {
      storage: 'dev',
      pattern: 'https://api.example.com/v1/mock',
      body: { ok: true, mocked: true },
      statusCode: 200,
      delayMs: 0,
      cors: true,
    });
    expect(onDone).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith('success', '已写入并启用 Mock', 'https://api.example.com/v1/user mock://ok');
  });

  it('锁定 QuickFaultForm 校验空 pattern 禁用与参数组装', async () => {
    const onDone = vi.fn();
    const { app, rpcCall } = createMockApp({
      rpcImpl: async () => ({ ruleLine: 'api.example.com/ resDelay://1500' }),
    });
    const ctx = createWhistleUiContext(app);

    render(
      React.createElement(ctx.QuickFaultForm, {
        storage: 'dev',
        defaultUrl: 'https://api.example.com/list',
        onDone,
      }),
    );

    const patternInput = screen.getByPlaceholderText('api.example.com/');
    const submitBtn = screen.getByRole('button', { name: '注入故障' });
    fireEvent.change(patternInput, { target: { value: '' } });
    expect((submitBtn as HTMLButtonElement).disabled).toBe(true);

    fireEvent.change(patternInput, { target: { value: 'https://api.example.com/v1/' } });
    fireEvent.change(screen.getByPlaceholderText('如 502'), { target: { value: '502' } });
    fireEvent.click(submitBtn);

    await waitFor(() => expect(rpcCall).toHaveBeenCalledTimes(1));
    expect(rpcCall).toHaveBeenCalledWith('injectFault', {
      storage: 'dev',
      pattern: 'https://api.example.com/v1/',
      delayMs: 1500,
      statusCode: 502,
      disableCache: true,
      disableEncoding: false,
    });
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it('锁定 newInstanceFormRequest 的 BIND_NONE 默认值与 RuleMatchResultView/ReplayDiffView 渲染', () => {
    const { app } = createMockApp();
    const ctx = createWhistleUiContext(app);

    const req = ctx.newInstanceFormRequest({
      environments: [{ id: 'e1', name: 'Env 1' }],
      defaultBindEnvId: 'missing',
    });
    const bindField = req.fields.find((f: { key: string }) => f.key === 'bindTo');
    expect(bindField.initial).toBe(ctx.BIND_NONE);
    expect(bindField.options[0].value).toBe(ctx.BIND_NONE);

    render(
      React.createElement(
        React.Fragment,
        null,
        React.createElement(ctx.RuleMatchResultView, {
          result: {
            method: 'POST',
            matched: [{ group: 'warren-mock', lineNumber: 2, line: 'a.com mock://1', selected: true }],
            effectiveRules: { hosts: ['127.0.0.1'], urls: [], protocols: { resDelay: '300' } },
          },
        }),
        React.createElement(ctx.ReplayDiffView, {
          replayRes: {
            original: { status: 200 },
            replayed: { status: 502 },
            diff: {
              changed: true,
              headersDiff: { added: { 'x-a': '1' }, removed: {}, changed: {} },
              jsonDiff: { added: [], removed: [], changed: [{ path: '$.ok', from: true, to: false }] },
            },
          },
        }),
      ),
    );

    expect(screen.getByText('命中 1 条规则')).toBeTruthy();
    expect(screen.getByText('warren-mock#L2')).toBeTruthy();
    expect(screen.getByText('重放结果对比')).toBeTruthy();
    expect(screen.getByText('响应存在差异')).toBeTruthy();
  });
});
