import * as React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { PLUGIN_UI } from '@/lib/plugin-ui';
import { createIntentForms } from '../../plugins/whistle/ui/intent-forms.js';
import { createWhistleUiContext } from '../../plugins/whistle/ui/shared.js';

function createMockCtx(rpcImpl: (method: string, params?: Record<string, unknown>) => Promise<unknown>) {
  const rpcCall = vi.fn(rpcImpl);
  const notify = vi.fn();
  const app = {
    h: React.createElement,
    React,
    ui: PLUGIN_UI,
    rpc: { call: rpcCall },
    shell: {
      notify,
      openForm: vi.fn(async () => null),
      openTab: vi.fn(async () => {}),
      highlight: vi.fn(async () => {}),
    },
    useSignal: vi.fn(),
  };
  const ctx = createWhistleUiContext(app);
  const forms = createIntentForms(ctx);
  return { ctx, forms, rpcCall, notify };
}

describe('W3B whistle ui/intent-forms.js 行为单测', () => {
  it('EnsureBoundButton 一键调用 ensureBound 并回调 onBound', async () => {
    const onBound = vi.fn();
    const { forms, rpcCall } = createMockCtx(async (method) => {
      if (method === 'ensureBound') return { storage: 'env-e1', port: 8905, created: true, bound: true };
      return {};
    });

    render(
      React.createElement(forms.EnsureBoundButton, {
        environmentId: 'e1',
        onBound,
      }),
    );

    fireEvent.click(screen.getByRole('button', { name: '一键建实例并绑定' }));
    await waitFor(() => expect(rpcCall).toHaveBeenCalledWith('ensureBound', { environmentId: 'e1' }));
    await waitFor(() => expect(onBound).toHaveBeenCalledTimes(1));
  });

  it('PatchTrafficForm 校验非法 JSON 并正确提交 reqHeaders/resMerge', async () => {
    const onDone = vi.fn();
    const { forms, rpcCall } = createMockCtx(async (method) => {
      if (method === 'patchTraffic') return { ruleLine: 'https://api.example.com/v1/ reqHeaders://{...}' };
      return {};
    });

    render(
      React.createElement(forms.PatchTrafficForm, {
        storage: 'dev',
        defaultUrl: 'https://api.example.com/orders',
        onDone,
      }),
    );

    const reqHdrArea = screen.getByPlaceholderText('{"x-debug":"1"}');
    fireEvent.change(reqHdrArea, { target: { value: '{bad-json' } });
    fireEvent.click(screen.getByRole('button', { name: '应用 Patch' }));
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(rpcCall).not.toHaveBeenCalled();

    fireEvent.change(reqHdrArea, { target: { value: '{"x-canary":"1"}' } });
    fireEvent.change(screen.getByPlaceholderText('{"featureFlag":true}'), { target: { value: '{"ok":true}' } });
    fireEvent.click(screen.getByRole('button', { name: '应用 Patch' }));

    await waitFor(() =>
      expect(rpcCall).toHaveBeenCalledWith('patchTraffic', {
        storage: 'dev',
        pattern: 'https://api.example.com/api/',
        reqHeaders: { 'x-canary': '1' },
        resMerge: { ok: true },
      }),
    );
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it('ChaosFaultForm 支持 3G / Slow 4G / 断网 Offline 弱网预设一键应用', async () => {
    const onDone = vi.fn();
    const { forms, rpcCall } = createMockCtx(async (method) => {
      if (method === 'injectFault') return { ruleLine: 'https://api.example.com/api/ enable://abort' };
      return {};
    });

    render(
      React.createElement(forms.ChaosFaultForm, {
        storage: 'dev',
        defaultUrl: 'https://api.example.com/list',
        onDone,
      }),
    );

    fireEvent.click(screen.getByRole('button', { name: '3G 弱网' }));
    await waitFor(() =>
      expect(rpcCall).toHaveBeenCalledWith('injectFault', {
        storage: 'dev',
        pattern: 'https://api.example.com/api/',
        profile: '3g',
        disableCache: true,
        disableEncoding: false,
      }),
    );

    fireEvent.click(screen.getByRole('button', { name: '断网 Offline' }));
    await waitFor(() =>
      expect(rpcCall).toHaveBeenCalledWith('injectFault', {
        storage: 'dev',
        pattern: 'https://api.example.com/api/',
        profile: 'offline',
        disableCache: true,
        disableEncoding: false,
      }),
    );
  });

  it('CaptureActionsBar 支持 W-08 Capture → Mock 固化及 Fetch/Playwright 片段复制', async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(globalThis.navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });
    const onMockApplied = vi.fn();
    const { forms, rpcCall } = createMockCtx(async (method, params) => {
      if (method === 'toSnippet') {
        return { snippet: `// snippet for ${String(params?.target)}` };
      }
      if (method === 'quickMock') {
        return { ruleLine: 'https://api.example.com/v1/user resBody://{mock}' };
      }
      return {};
    });

    render(
      React.createElement(
        React.Fragment,
        null,
        React.createElement(forms.MultiEnvBadge, {
          instance: {
            environments: [
              { id: 'e1', name: 'Env A' },
              { id: 'e2', name: 'Env B' },
            ],
          },
        }),
        React.createElement(forms.CaptureActionsBar, {
          storage: 'dev',
          entry: {
            entryId: 'req-9',
            url: 'https://api.example.com/v1/user?id=1',
            status: 200,
            responseBody: { name: 'alice' },
          },
          onMockApplied,
        }),
      ),
    );

    expect(screen.getByText('Env A 等 2 个环境')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '复制 Playwright Route' }));
    await waitFor(() =>
      expect(rpcCall).toHaveBeenCalledWith('toSnippet', {
        storage: 'dev',
        reqId: 'req-9',
        target: 'playwright-route',
      }),
    );
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('// snippet for playwright-route'));

    fireEvent.click(screen.getByRole('button', { name: '固化为 Mock' }));
    const mockEditor = await screen.findByDisplayValue(/"name": "alice"/);
    fireEvent.change(mockEditor, { target: { value: '{"name":"mocked"}' } });
    fireEvent.click(screen.getByRole('button', { name: '应用 Mock' }));

    await waitFor(() =>
      expect(rpcCall).toHaveBeenCalledWith('quickMock', {
        storage: 'dev',
        pattern: 'https://api.example.com/v1/user',
        statusCode: 200,
        body: { name: 'mocked' },
        cors: true,
      }),
    );
    expect(onMockApplied).toHaveBeenCalledTimes(1);
  });

  it('CF-P2-29: ChaosFaultForm 与 CaptureActionsBar 阻断非法数值输入并提示错误', async () => {
    const { forms, rpcCall, notify } = createMockCtx(async () => ({}));
    render(
      React.createElement(
        React.Fragment,
        null,
        React.createElement(forms.ChaosFaultForm, {
          storage: 'dev',
          defaultUrl: 'https://api.example.com/list',
          onDone: () => {},
        }),
        React.createElement(forms.CaptureActionsBar, {
          storage: 'dev',
          entry: { entryId: 'req-1', url: 'https://api.example.com/v1', status: 200, responseBody: { ok: true } },
          onMockApplied: () => {},
        }),
      ),
    );

    fireEvent.change(screen.getByPlaceholderText('300'), { target: { value: 'abc' } });
    fireEvent.click(screen.getByRole('button', { name: '注入故障' }));
    await waitFor(() => expect(notify).toHaveBeenCalled());
    expect(rpcCall).not.toHaveBeenCalled();

    notify.mockClear();
    fireEvent.click(screen.getByRole('button', { name: '固化为 Mock' }));
    const statusInput = await screen.findByDisplayValue('200');
    fireEvent.change(statusInput, { target: { value: 'abc' } });
    fireEvent.click(screen.getByRole('button', { name: '应用 Mock' }));
    await waitFor(() => expect(notify).toHaveBeenCalled());
    expect(rpcCall).not.toHaveBeenCalled();
  });
});
