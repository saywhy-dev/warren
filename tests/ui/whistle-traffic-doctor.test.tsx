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

  it('OD-5: UI 导出 HAR 弹窗默认导出明文、常驻不可折叠红色风险警告并支持切换脱敏版本', async () => {
    const sampleEntry = {
      entryId: 'req-har-1',
      url: 'https://api.example.com/v1/profile',
      method: 'GET',
      status: 200,
      requestHeaders: { host: 'api.example.com' },
      responseHeaders: { 'content-type': 'application/json' },
      responseBody: '{"ok":true}',
      timings: { total: 18 },
      matchedRules: [],
    };
    const { tabs, rpcCall } = createMockApp(async (method) => {
      if (method === 'traffic') return { entries: [sampleEntry] };
      if (method === 'export') return { file: '/Users/demo/Desktop/out.har' };
      return {};
    });

    render(
      React.createElement(tabs.TrafficTab, {
        instance: { storage: 'dev', alive: true, port: 8901, environmentId: 'env-1' },
        environmentId: 'env-1',
        busy: false,
        run: vi.fn(async (work: () => Promise<unknown>) => work()),
        signalTick: 0,
      }),
    );

    await screen.findByText('api.example.com/v1/profile');
    fireEvent.click(screen.getByRole('button', { name: '导出 HAR' }));

    const warning = await screen.findByRole('alert');
    expect(warning.textContent).toContain('明文凭据风险警告');
    expect(warning.textContent).toContain('Cookie');

    const toggle = screen.getByRole('checkbox', {
      name: /仅导出脱敏版本/,
    }) as HTMLInputElement;
    expect(toggle.checked).toBe(false);

    const dirInput = screen.getByPlaceholderText('输入绝对目录路径（如桌面或下载目录）');
    fireEvent.change(dirInput, { target: { value: '/Users/demo/Desktop' } });
    fireEvent.click(screen.getByRole('button', { name: '导出原始明文 HAR' }));
    await waitFor(() =>
      expect(rpcCall).toHaveBeenCalledWith('export', {
        storage: 'dev',
        type: 'har',
        directory: '/Users/demo/Desktop',
        includeSensitive: true,
      }),
    );

    // 重新打开弹窗并勾选「仅导出脱敏版本」
    await waitFor(() => expect(screen.queryByText('明文凭据风险警告')).toBeNull());
    fireEvent.click(screen.getByRole('button', { name: '导出 HAR' }));
    const toggle2 = (await screen.findByRole('checkbox', { name: /仅导出脱敏版本/ })) as HTMLInputElement;
    fireEvent.click(toggle2);
    expect(toggle2.checked).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: '导出脱敏 HAR' }));
    await waitFor(() =>
      expect(rpcCall).toHaveBeenCalledWith('export', {
        storage: 'dev',
        type: 'har',
        directory: '/Users/demo/Desktop',
        includeSensitive: false,
      }),
    );
  });
});
