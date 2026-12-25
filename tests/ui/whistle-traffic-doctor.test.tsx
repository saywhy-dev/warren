import * as React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { PLUGIN_UI } from '@/lib/plugin-ui';
import { createWhistleUiContext } from '../../plugins/whistle/ui/shared.js';
import { createTrafficDoctorTabs } from '../../plugins/whistle/ui/traffic-doctor.js';

function createMockApp(rpcImpl: (method: string, params?: Record<string, unknown>) => Promise<unknown>) {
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
  const tabs = createTrafficDoctorTabs(ctx);
  return { app, ctx, tabs, rpcCall, notify };
}

describe('whistle TrafficTab 与 DoctorTab 行为锁单测', () => {
  it('锁定 TrafficTab doCaptureLink 与 Headers JSON 格式校验阻断', async () => {
    const sampleEntry = {
      entryId: 'req-1',
      url: 'https://api.example.com/v1/orders',
      method: 'POST',
      status: 200,
      requestHeaders: { 'x-trace': 'abc' },
      requestBody: '{"id":1}',
      responseHeaders: { 'content-type': 'application/json' },
      responseBody: '{"ok":true}',
      timings: { total: 42 },
      matchedRules: [],
    };
    const writeText = vi.fn(async () => {});
    Object.defineProperty(globalThis.navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });

    const { tabs, rpcCall } = createMockApp(async (method) => {
      if (method === 'traffic') return { entries: [sampleEntry] };
      if (method === 'captureLink') return { url: 'http://127.0.0.1:8901/#network?dataUrl=snap' };
      return {};
    });

    const run = vi.fn(async (work: () => Promise<unknown>) => work());
    render(
      React.createElement(tabs.TrafficTab, {
        instance: { storage: 'dev', alive: true, port: 8901, environmentId: 'env-1' },
        environmentId: 'env-1',
        busy: false,
        run,
        signalTick: 0,
      }),
    );

    await screen.findByText('api.example.com/v1/orders');

    fireEvent.click(screen.getByRole('button', { name: '排障链接' }));
    await waitFor(() =>
      expect(rpcCall).toHaveBeenCalledWith('captureLink', {
        storage: 'dev',
        environmentId: 'env-1',
        open: true,
      }),
    );
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('http://127.0.0.1:8901/#network?dataUrl=snap'));

    fireEvent.click(screen.getByRole('tab', { name: '编辑并重放（带 Diff）' }));
    const headersArea = await screen.findByDisplayValue(/"x-trace": "abc"/);
    fireEvent.change(headersArea, { target: { value: '{broken-json' } });
    fireEvent.click(screen.getByRole('button', { name: '执行重放并对比' }));

    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toContain('Headers JSON 格式错误');
    expect(rpcCall).not.toHaveBeenCalledWith('replay', expect.anything());
  });

  it('锁定 DoctorTab 检查项渲染与 RPC 报错提示', async () => {
    const { tabs } = createMockApp(async (method) => {
      if (method === 'doctor') {
        return {
          ok: false,
          httpsCapture: false,
          allowMultipleChoice: true,
          checks: [
            { name: 'alive', ok: true },
            { name: 'https-capture', ok: false },
          ],
        };
      }
      if (method === 'agentStatus') {
        throw new Error('agent offline');
      }
      return {};
    });

    render(
      React.createElement(tabs.DoctorTab, {
        instance: { storage: 'dev', alive: true, port: 8901 },
        busy: false,
        run: vi.fn(async (work: () => Promise<unknown>) => work()),
        signalTick: 0,
      }),
    );

    expect(await screen.findByText('实例存活')).toBeTruthy();
    expect(screen.getByText('HTTPS 解密抓包')).toBeTruthy();
    expect(screen.getByText('存在异常项')).toBeTruthy();
    expect(screen.getByRole('button', { name: '修复：开启 HTTPS 解密' })).toBeTruthy();

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('代理状态读取失败：agent offline');
  });
});
