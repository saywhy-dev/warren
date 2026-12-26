import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '@/app/App';
import { OverlayCard } from '@/app/overlay-card';
import { AlertDialog, AlertDialogContent, AlertDialogTitle } from '@/components/ui/alert-dialog';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog';
import { EnvironmentSpaceSwitcher } from '@/features/environments/environment-space-switcher';
import { InspectorResizeHandle } from '@/features/environments/inspector-resize-handle';
import { SettingsPage } from '@/features/settings/settings-page';
import { applyTheme } from '@/lib/theme';
import { installMockEnvApi } from './setup';

describe('Wave 3 UI / A11y / Focus regressions', () => {
  beforeEach(() => {
    installMockEnvApi();
  });

  afterEach(() => {
    vi.useRealTimers();
    delete document.documentElement.dataset.themeSweep;
  });

  it('OverlayCard 与 Dialog/AlertDialog 具备矮视口滚动与响应裁剪类 (CF-P1-16)', () => {
    const { container } = render(
      <OverlayCard title="审批" onClose={vi.fn()} onSubmit={vi.fn()} footer={<button type="submit">OK</button>}>
        <p>内容</p>
      </OverlayCard>,
    );
    const dlg = container.querySelector('dialog')!;
    const form = container.querySelector('form')!;
    expect(dlg.className).toContain('[@media(min-height:420px)]:max-h-[calc(100vh-32px)]');
    expect(dlg.className).toContain('[@media(min-height:420px)]:overflow-hidden');
    expect(form.className).toContain('[@media(min-height:420px)]:overflow-hidden');

    render(
      <AlertDialog open>
        <AlertDialogContent data-testid="ad">
          <AlertDialogTitle>AD</AlertDialogTitle>
        </AlertDialogContent>
      </AlertDialog>,
    );
    render(
      <Dialog open>
        <DialogContent data-testid="dg">
          <DialogTitle>DG</DialogTitle>
        </DialogContent>
      </Dialog>,
    );
    expect(screen.getByTestId('ad').className).toContain('max-h-[calc(100dvh-2rem)]');
    expect(screen.getByTestId('ad').className).toContain('overflow-y-auto');
    expect(screen.getByTestId('dg').className).toContain('max-h-[calc(100dvh-2rem)]');
    expect(screen.getByTestId('dg').className).toContain('overflow-y-auto');
  });

  it('InspectorResizeHandle 复用 capturePointerDrag 处理 lostpointercapture 并忽略异源 pointerId (CF-P1-17)', () => {
    const { getByRole } = render(
      <InspectorResizeHandle controls="pane" value={300} defaultValue={300} min={160} max={600} onResize={vi.fn()} />,
    );
    const handle = getByRole('separator');
    fireEvent.pointerDown(handle, { button: 0, pointerId: 10, clientY: 500 });
    expect(handle.dataset.dragging).toBe('true');

    const lostEv = new Event('lostpointercapture');
    Object.defineProperty(lostEv, 'pointerId', { value: 10 });
    handle.dispatchEvent(lostEv);
    expect(handle.dataset.dragging).toBeUndefined();

    fireEvent.pointerDown(handle, { button: 0, pointerId: 11, clientY: 500 });
    const foreignUp = new Event('pointerup');
    Object.defineProperty(foreignUp, 'pointerId', { value: 77 });
    window.dispatchEvent(foreignUp);
    expect(handle.dataset.dragging).toBe('true');
    window.dispatchEvent(new Event('blur'));
    expect(handle.dataset.dragging).toBeUndefined();
  });

  it('EnvironmentSpaceSwitcher 实现 roving tabIndex 与方向键/Home/End 漫游 (CF-P2-25)', () => {
    const onSelect = vi.fn();
    render(
      <EnvironmentSpaceSwitcher
        spaces={[
          { id: 'person', label: '我的空间', owner: 'none', tabs: [] },
          { id: 'agent', label: 'Agent 空间', owner: 'none', tabs: [] },
        ]}
        activeSpaceId="person"
        onSelect={onSelect}
      />,
    );
    const tabs = screen.getAllByRole('tab');
    expect(tabs.map((t) => t.tabIndex)).toEqual([0, -1]);
    tabs[0]!.focus();
    fireEvent.keyDown(tabs[0]!, { key: 'ArrowRight' });
    expect(document.activeElement).toBe(tabs[1]);
    expect(onSelect).toHaveBeenCalledWith('agent');
    fireEvent.keyDown(tabs[1]!, { key: 'Home' });
    expect(document.activeElement).toBe(tabs[0]);
    fireEvent.keyDown(tabs[0]!, { key: 'End' });
    expect(document.activeElement).toBe(tabs[1]);
  });

  it('applyTheme startViewTransition 挂起时 800ms 超时自动清理 data-theme-sweep (CF-P2-27)', () => {
    vi.useFakeTimers();
    const doc = document as unknown as {
      startViewTransition?: (cb: () => void) => { ready?: Promise<void>; finished?: Promise<void> };
    };
    const orig = doc.startViewTransition;
    doc.startViewTransition = (cb) => {
      cb();
      return { ready: Promise.resolve(), finished: new Promise<void>(() => {}) };
    };
    try {
      applyTheme('light', 'neutral', undefined, { animate: true });
      expect(document.documentElement.dataset.themeSweep).toBe('active');
      vi.advanceTimersByTime(800);
      expect(document.documentElement.dataset.themeSweep).toBeUndefined();
    } finally {
      doc.startViewTransition = orig;
    }
  });

  it('SettingsPage 在可编辑控件按 Escape 时阻断关闭并仅失焦 (CF-P2-28)', () => {
    const onClose = vi.fn();
    render(
      <SettingsPage
        section="general"
        onSectionChange={vi.fn()}
        onChanged={vi.fn()}
        onClose={onClose}
        pluginSections={[]}
        pluginErrors={[]}
        plugins={[]}
        environments={[]}
        activeSpace="person"
        layoutMode="single"
      />,
    );
    const ta = document.createElement('textarea');
    document.body.appendChild(ta);
    try {
      ta.focus();
      fireEvent.keyDown(ta, { key: 'Escape' });
      expect(onClose).not.toHaveBeenCalled();
      expect(document.activeElement).not.toBe(ta);
    } finally {
      ta.remove();
    }
  });

  it('App 在 overlay:closed 触发且焦点掉回 body 时回退聚焦可见控件 (CF-P3-01)', async () => {
    let closedCb: (() => void) | undefined;
    installMockEnvApi({
      onOverlayClosed: vi.fn((cb) => {
        closedCb = cb;
        return () => {
          closedCb = undefined;
        };
      }),
    });
    render(<App />);
    const btn = await screen
      .findByText(/新建环境|新建/i)
      .catch(() => document.querySelector('[data-slot="sidebar-create-env"]'));
    expect(btn).toBeTruthy();
    const target = document.querySelector<HTMLElement>('[data-slot="sidebar-create-env"]')!;
    target.getClientRects = () =>
      [
        { width: 100, height: 32, top: 0, left: 0, right: 100, bottom: 32, x: 0, y: 0, toJSON: () => ({}) },
      ] as unknown as DOMRectList;
    document.body.focus();
    closedCb?.();
    await Promise.resolve();
    expect(document.activeElement).not.toBe(document.body);
  });
});
