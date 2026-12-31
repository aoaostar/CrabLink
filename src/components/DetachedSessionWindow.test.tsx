import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { desktopApi, type Connection } from '../api';
import { requestReattach } from '../nativeDocking';
import DetachedSessionWindow from './DetachedSessionWindow';
import type { AdoptSessionPayload } from '../nativeDocking';

const docking = vi.hoisted(() => ({
  onAttach: null as null | ((payload: { connectionId: string; sourceLabel: string; sourceTabKey?: string }) => void),
  onMerged: null as null | ((payload: { tabKey?: string }) => void),
  onAck: null as null | ((payload: { label: string; handoffId: string }) => void),
  onReady: null as null | ((payload: { label: string }) => void),
  onAdopt: null as null | ((payload: AdoptSessionPayload) => void),
  onOpenSessionTab: null as null | ((payload: { connectionId: string; requestId?: string }) => void),
  notifyMerged: vi.fn(),
  notifyAdoptSession: vi.fn(),
  notifyAdoptAck: vi.fn(),
  notifyAdoptReady: vi.fn(),
  destroyWindow: vi.fn(),
  acquireChip: vi.fn(async (..._args: unknown[]) => 'rdp-chip-test1'),
  releasePreview: vi.fn(async (_label: string) => undefined),
}));

vi.mock('../nativeWindow', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../nativeWindow')>()),
  currentNativeWindow: () => ({
    label: 'rdp-detached-self',
    destroy: docking.destroyWindow,
    close: vi.fn(() => Promise.resolve()),
    show: vi.fn(() => Promise.resolve()),
    setFocus: vi.fn(() => Promise.resolve()),
    isMaximized: () => Promise.resolve(false),
    isFullscreen: () => Promise.resolve(false),
    onResized: () => Promise.resolve(() => undefined),
    onCloseRequested: () => Promise.resolve(() => undefined),
  }),
}));

vi.mock('../nativeDocking', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../nativeDocking')>();
  return {
    ...actual,
    requestReattach: vi.fn().mockResolvedValue(undefined),
    closeWindowByLabel: vi.fn().mockResolvedValue(undefined),
    onTabDropHoverChange: () => Promise.resolve(() => undefined),
    notifyAdoptSession: (...args: unknown[]) => docking.notifyAdoptSession(...args),
    notifyAdoptAck: (...args: unknown[]) => docking.notifyAdoptAck(...args),
    notifyAdoptReady: () => docking.notifyAdoptReady(),
    onAdoptSessionRequested: (handler: NonNullable<typeof docking.onAdopt>) => {
      docking.onAdopt = handler;
      return Promise.resolve(() => undefined);
    },
    onAdoptAckRequested: (handler: NonNullable<typeof docking.onAck>) => {
      docking.onAck = handler;
      return Promise.resolve(() => undefined);
    },
    onAdoptReadyRequested: (handler: NonNullable<typeof docking.onReady>) => {
      docking.onReady = handler;
      return Promise.resolve(() => undefined);
    },
    onAttachTabRequested: (handler: NonNullable<typeof docking.onAttach>) => {
      docking.onAttach = handler;
      return Promise.resolve(() => undefined);
    },
    onOpenSessionTabRequested: (handler: NonNullable<typeof docking.onOpenSessionTab>) => {
      docking.onOpenSessionTab = handler;
      return Promise.resolve(() => undefined);
    },
    acquireDragChipWindow: (...args: unknown[]) => docking.acquireChip(...args),
    releaseDragPreviewWindow: (label: string) => docking.releasePreview(label),
    onReattachCompleted: (handler: NonNullable<typeof docking.onMerged>) => {
      docking.onMerged = handler;
      return Promise.resolve(() => undefined);
    },
    notifyReattachCompleted: (...args: unknown[]) => {
      docking.notifyMerged(...args);
      return Promise.resolve();
    },
    focusCurrentNativeWindow: () => Promise.resolve(),
  };
});

const connection: Connection = {
  id: 'connection-1', name: '测试服务器', protocol: 'rdp', host: '127.0.0.1', port: 3389,
  username: 'test', tags: [], description: '', has_password: false,
  server_key_fingerprint: null, width: 1280, height: 720, scale_factor: 100,
  dynamic_resolution: true, clipboard: true, last_used_at: null,
  created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
};

afterEach(() => {
  cleanup();
});

describe('detached RDP window', () => {
  beforeEach(() => {
    docking.onAttach = null;
    docking.onMerged = null;
    docking.onAck = null;
    docking.onReady = null;
    docking.onAdopt = null;
    docking.notifyMerged.mockReset();
    docking.notifyAdoptSession.mockReset().mockResolvedValue(undefined);
    docking.notifyAdoptAck.mockReset().mockResolvedValue(undefined);
    docking.notifyAdoptReady.mockReset().mockResolvedValue(undefined);
    docking.destroyWindow.mockReset().mockResolvedValue(undefined);
    vi.mocked(requestReattach).mockClear();
  });

  it('requests docking back into the main window with the tab key and session id', async () => {
    vi.spyOn(desktopApi, 'get').mockResolvedValue(connection);
    const user = userEvent.setup();
    render(<DetachedSessionWindow id="connection-1" initialSessionId="sess-abc" />);
    vi.spyOn(desktopApi, 'attachRdp').mockReturnValue(new Promise(() => undefined));

    const mergeButtons = await screen.findAllByRole('button', { name: '合并回主窗口' });
    await user.click(mergeButtons[0]);
    await waitFor(() => expect(requestReattach).toHaveBeenCalledWith('connection-1', expect.any(String), 'sess-abc'));
  });

  it('drags by pointer with threshold feedback without changing cursor and cancels cleanly on Escape', async () => {
    vi.spyOn(desktopApi, 'get').mockResolvedValue(connection);
    render(<DetachedSessionWindow id="connection-1" />);

    const labelButton = await screen.findByRole('button', { name: '测试服务器' });
    const tab = labelButton.closest('.detached-tab') as HTMLElement;
    expect(tab).not.toBeNull();
    expect(tab.classList.contains('cursor-grab')).toBe(false);
    expect(tab.classList.contains('cursor-grabbing')).toBe(false);

    // Small movement stays a click, not a drag.
    fireEvent.pointerDown(labelButton, { button: 0, pointerId: 1, clientX: 40, clientY: 20 });
    fireEvent.pointerMove(labelButton, { pointerId: 1, clientX: 43, clientY: 22 });
    expect(tab.classList.contains('cursor-grabbing')).toBe(false);

    // Crossing threshold keeps the default cursor style unchanged.
    fireEvent.pointerMove(window, { pointerId: 1, clientX: 90, clientY: 20 });
    await waitFor(() => expect(tab.className).toContain('opacity-60'));
    expect(tab.classList.contains('cursor-grab')).toBe(false);
    expect(tab.classList.contains('cursor-grabbing')).toBe(false);

    // Escape cancels before release without detaching.
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => expect(tab.className).not.toContain('opacity-60'));
    expect(tab.classList.contains('cursor-grab')).toBe(false);
    expect(tab.classList.contains('cursor-grabbing')).toBe(false);
    fireEvent.pointerUp(window, { pointerId: 1, clientX: 90, clientY: 20 });
  });

  it('opens incoming open-session-tab requests as tabs in this window and dedupes retried requestIds', async () => {
    const second: Connection = { ...connection, id: 'connection-2', name: '第二台服务器' };
    vi.spyOn(desktopApi, 'get').mockImplementation(async (targetId: string) => targetId === 'connection-2' ? second : connection);
    vi.spyOn(desktopApi, 'attachRdp').mockReturnValue(new Promise(() => undefined));

    render(<DetachedSessionWindow id="connection-1" initialSessionId="sess-host-1" />);
    expect(await screen.findByRole('button', { name: '测试服务器' })).toBeVisible();

    await act(async () => { docking.onOpenSessionTab?.({ connectionId: 'connection-2', requestId: 'req-dup' }); });
    // Duplicate delivery from boot-covering retry with the same requestId must be ignored.
    await act(async () => { docking.onOpenSessionTab?.({ connectionId: 'connection-2', requestId: 'req-dup' }); });

    expect(await screen.findByRole('button', { name: '第二台服务器' })).toBeVisible();
    expect(screen.getAllByRole('button', { name: '第二台服务器' })).toHaveLength(1);
    expect(screen.getByRole('button', { name: '测试服务器' })).toBeVisible();
    expect(document.querySelectorAll('.detached-tab')).toHaveLength(2);
  });

  it('drags a single-tab detached window tab as a movable/mergeable chip instead of moving the OS window', async () => {
    vi.spyOn(desktopApi, 'get').mockResolvedValue(connection);
    vi.spyOn(desktopApi, 'attachRdp').mockReturnValue(new Promise(() => undefined));
    docking.acquireChip.mockClear();

    render(<DetachedSessionWindow id="connection-1" initialSessionId="sess-single-1" />);
    const labelButton = await screen.findByRole('button', { name: '测试服务器' });
    const tab = labelButton.closest('.detached-tab') as HTMLElement;
    tab.getBoundingClientRect = () => ({ x: 20, y: 4, left: 20, top: 4, right: 180, bottom: 32, width: 160, height: 28, toJSON: () => ({}) });

    fireEvent.pointerDown(labelButton, { button: 0, pointerId: 11, clientX: 40, clientY: 16 });
    fireEvent.pointerMove(window, { pointerId: 11, clientX: 90, clientY: 240 });

    // Pool preview chip requested for the single tab rather than moving the source OS window.
    await waitFor(() => expect(docking.acquireChip).toHaveBeenCalledWith('测试服务器', expect.any(Number), expect.any(Number), true));
    fireEvent.keyDown(window, { key: 'Escape' });
  });

  it('stops the backend RDP session by session id only on explicit tab close', async () => {
    vi.spyOn(desktopApi, 'get').mockResolvedValue(connection);
    vi.spyOn(desktopApi, 'attachRdp').mockReturnValue(new Promise(() => undefined));
    const stop = vi.spyOn(desktopApi, 'stopRdp').mockResolvedValue(undefined);
    const user = userEvent.setup();
    render(<DetachedSessionWindow id="connection-1" initialSessionId="sess-keep-1" />);

    await screen.findByRole('button', { name: '关闭会话标签 测试服务器' });
    await user.click(screen.getByRole('button', { name: '关闭会话标签 测试服务器' }));
    expect(stop).toHaveBeenCalledWith('sess-keep-1');
    expect(docking.destroyWindow).toHaveBeenCalled();
  });

  it('keeps the source tab until the preview acks adoption, then removes it without stopping RDP', async () => {
    const second: Connection = { ...connection, id: 'connection-2', name: '第二台服务器' };
    vi.spyOn(desktopApi, 'get').mockImplementation(async (targetId: string) => targetId === 'connection-2' ? second : connection);
    vi.spyOn(desktopApi, 'attachRdp').mockReturnValue(new Promise(() => undefined));
    docking.acquireChip.mockClear().mockResolvedValue('rdp-chip-test1');
    const stop = vi.spyOn(desktopApi, 'stopRdp').mockResolvedValue(undefined);

    render(<DetachedSessionWindow id="connection-1" initialSessionId="sess-live-1" />);
    await screen.findByRole('button', { name: '关闭会话标签 测试服务器' });
    await act(async () => { docking.onAttach?.({ connectionId: 'connection-2', sourceLabel: 'rdp-other' }); });
    await screen.findByRole('button', { name: '关闭会话标签 第二台服务器' });
    stop.mockClear();

    const secondLabel = screen.getByRole('button', { name: '第二台服务器' });
    const secondTab = secondLabel.closest('.detached-tab') as HTMLElement;
    secondTab.getBoundingClientRect = () => ({ x: 220, y: 4, left: 220, top: 4, right: 420, bottom: 32, width: 200, height: 28, toJSON: () => ({}) });

    fireEvent.pointerDown(secondLabel, { button: 0, pointerId: 7, clientX: 240, clientY: 16 });
    fireEvent.pointerMove(window, { pointerId: 7, clientX: 280, clientY: 260 });
    await waitFor(() => expect(docking.acquireChip).toHaveBeenCalledWith('第二台服务器', expect.any(Number), expect.any(Number), true));
    fireEvent.pointerUp(window, { pointerId: 7, clientX: 280, clientY: 260 });

    // Source tab must still be present and connected until preview acks.
    await waitFor(() => expect(docking.notifyAdoptSession).toHaveBeenCalled());
    expect(screen.getByRole('button', { name: '关闭会话标签 第二台服务器' })).toBeVisible();

    const [, , sessionIdArg, handoffIdArg] = docking.notifyAdoptSession.mock.calls[0] as [string, string, string | undefined, string];
    expect(sessionIdArg).toBeUndefined();
    expect(handoffIdArg).toBeTruthy();

    await act(async () => {
      docking.onAck?.({ label: 'rdp-chip-test1', handoffId: handoffIdArg });
    });
    await waitFor(() => expect(screen.queryByRole('button', { name: '关闭会话标签 第二台服务器' })).toBeNull());
    expect(stop).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: '关闭会话标签 测试服务器' })).toBeVisible();
  });

  it('adopts an incoming session in a tearoff preview window and acks the source window', async () => {
    vi.spyOn(desktopApi, 'get').mockResolvedValue(connection);
    const attach = vi.spyOn(desktopApi, 'attachRdp').mockReturnValue(new Promise(() => undefined));

    render(<DetachedSessionWindow id="connection-1" initialSessionId="sess-preview-1" tearoff />);
    expect(await screen.findByText('松手拆出 · 拖回标签栏取消')).toBeVisible();

    await act(async () => {
      docking.onAdopt?.({
        connectionId: 'connection-1',
        sessionId: 'sess-preview-1',
        sourceLabel: 'main',
        handoffId: 'handoff-xyz',
        targetLabel: 'rdp-detached-self',
      });
    });

    await waitFor(() => expect(docking.notifyAdoptAck).toHaveBeenCalledWith('main', 'handoff-xyz'));
    expect(screen.queryByText('松手拆出 · 拖回标签栏取消')).toBeNull();
    expect(screen.getByRole('button', { name: '测试服务器' })).toBeVisible();
    await waitFor(() => expect(attach).toHaveBeenCalledWith('sess-preview-1'));
  });

  it('absorbs a tab merged from another window and only removes merged tabs locally', async () => {
    const second: Connection = { ...connection, id: 'connection-2', name: '第二台服务器' };
    vi.spyOn(desktopApi, 'get').mockImplementation(async (targetId: string) => targetId === 'connection-2' ? second : connection);
    render(<DetachedSessionWindow id="connection-1" />);

    expect(await screen.findByRole('button', { name: '关闭会话标签 测试服务器' })).toBeVisible();
    expect(docking.onAttach).not.toBeNull();

    await act(async () => {
      docking.onAttach?.({ connectionId: 'connection-2', sourceLabel: 'rdp-source', sourceTabKey: 'tab-src-1' });
    });

    expect(await screen.findByRole('button', { name: '关闭会话标签 第二台服务器' })).toBeVisible();
    expect(docking.notifyMerged).toHaveBeenCalledWith('rdp-source', 'tab-src-1');
    expect(screen.getByRole('button', { name: '关闭会话标签 测试服务器' })).toBeVisible();
    expect(screen.getByRole('button', { name: '关闭会话标签 第二台服务器' })).toBeVisible();

    const firstTabKey = document.querySelector('.detached-tab')?.getAttribute('data-tab-key') ?? '';
    await act(async () => {
      docking.onMerged?.({ tabKey: firstTabKey });
    });
    await waitFor(() => expect(screen.queryByRole('button', { name: '关闭会话标签 测试服务器' })).toBeNull());
    expect(screen.getByRole('button', { name: '关闭会话标签 第二台服务器' })).toBeVisible();

    // Merging out the last remaining tab must destroy the OS window directly.
    const secondTabKey = document.querySelector('.detached-tab')?.getAttribute('data-tab-key') ?? '';
    await act(async () => {
      docking.onMerged?.({ tabKey: secondTabKey });
    });
    await waitFor(() => expect(docking.destroyWindow).toHaveBeenCalled());
    expect(screen.queryByText('正在加载连接配置')).toBeNull();
  });
});
