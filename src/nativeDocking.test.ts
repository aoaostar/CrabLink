import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getAllWindows: vi.fn(),
  emitTo: vi.fn(),
  listen: vi.fn(),
}));

vi.mock('./nativeWindow', () => ({ currentNativeWindow: () => ({ label: 'rdp-detached-test', outerPosition: () => Promise.resolve({ x: 1000, y: 200 }), scaleFactor: () => Promise.resolve(2) }) }));
vi.mock('@tauri-apps/api/window', () => ({ getAllWindows: mocks.getAllWindows }));
vi.mock('@tauri-apps/api/event', () => ({ emitTo: mocks.emitTo, listen: mocks.listen }));

import { SESSION_HOST_LABEL, dropPointFromClient, findTabDropTarget, isMainTabDropTarget, notifyReattachCompleted, openInExistingSessionHost, requestReattach, sendTabToWindow } from './nativeDocking';

function win(label: string, x: number, y: number, width = 1280, height = 800, scale = 1) {
  return {
    label,
    outerPosition: () => Promise.resolve({ x, y }),
    outerSize: () => Promise.resolve({ width, height }),
    scaleFactor: () => Promise.resolve(scale),
    show: vi.fn(() => Promise.resolve()),
    unminimize: vi.fn(() => Promise.resolve()),
    setFocus: vi.fn(() => Promise.resolve()),
  };
}

describe('native RDP docking', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.emitTo.mockResolvedValue(undefined);
    mocks.listen.mockResolvedValue(vi.fn());
    mocks.getAllWindows.mockResolvedValue([win('main', 0, 0)]);
  });

  it('detects the main tab strip in physical coordinates under HiDPI', async () => {
    mocks.getAllWindows.mockResolvedValue([{
      label: 'main',
      outerPosition: () => Promise.resolve({ x: 200, y: 100 }),
      outerSize: () => Promise.resolve({ width: 1000, height: 800 }),
      scaleFactor: () => Promise.resolve(2),
    }]);

    await expect(isMainTabDropTarget(350, 130)).resolves.toBe(true);
    await expect(isMainTabDropTarget(350, 190)).resolves.toBe(true);
    await expect(isMainTabDropTarget(350, 240)).resolves.toBe(false);
    await expect(isMainTabDropTarget(150, 130)).resolves.toBe(false);
  });

  it('merges when dropped anywhere inside a visible session window body, not only the top strip', async () => {
    const other = win('rdp-target-body', 500, 100, 1000, 800, 1);
    mocks.getAllWindows.mockResolvedValue([win('rdp-detached-test', 0, 0, 1000, 800, 1), other]);

    // Deep inside target window body (well below 64px tab strip), still hits target.
    await expect(findTabDropTarget(800, 500)).resolves.toBe('rdp-target-body');
    // Outside target bounds returns null (desktop drop).
    await expect(findTabDropTarget(480, 500)).resolves.toBeNull();
  });

  it('skips minimized and hidden windows when resolving drop targets', async () => {
    const minimized = { ...win('rdp-minimized', 500, 100), isVisible: () => Promise.resolve(true), isMinimized: () => Promise.resolve(true) };
    const hidden = { ...win('rdp-hidden', 900, 100), isVisible: () => Promise.resolve(false), isMinimized: () => Promise.resolve(false) };
    const visible = { ...win('rdp-visible', 1300, 100), isVisible: () => Promise.resolve(true), isMinimized: () => Promise.resolve(false) };
    mocks.getAllWindows.mockResolvedValue([win('rdp-detached-test', 0, 0), minimized, hidden, visible]);

    await expect(findTabDropTarget(600, 120)).resolves.toBeNull();
    await expect(findTabDropTarget(1000, 120)).resolves.toBeNull();
    await expect(findTabDropTarget(1400, 120)).resolves.toBe('rdp-visible');
  });

  it('sends only the connection id and source window label for docking', async () => {
    await requestReattach('connection-1');
    expect(mocks.emitTo).toHaveBeenCalledWith('main', 'rdp:reattach', {
      connectionId: 'connection-1', sourceLabel: 'rdp-detached-test',
    });

    await notifyReattachCompleted('rdp-detached-test');
    expect(mocks.emitTo).toHaveBeenCalledWith('rdp-detached-test', 'rdp:merged', {});
  });

  it('merges into another detached window when main is closed and focuses it', async () => {
    const other = win('rdp-other-window', 900, 200);
    mocks.getAllWindows.mockResolvedValue([win('rdp-detached-test', 0, 0), other]);

    await requestReattach('connection-2');
    expect(mocks.emitTo).toHaveBeenCalledWith('rdp-other-window', 'rdp:attach-tab', {
      connectionId: 'connection-2', sourceLabel: 'rdp-detached-test',
    });
    expect(other.show).toHaveBeenCalled();
    expect(other.setFocus).toHaveBeenCalled();
  });

  it('finds a sibling detached window tab strip as a drop target while excluding itself', async () => {
    const other = win('rdp-other', 1000, 100, 1280, 800, 2); // logical left 500, top 50
    mocks.getAllWindows.mockResolvedValue([win('rdp-detached-test', 0, 0), other]);

    await expect(findTabDropTarget(150, 20)).resolves.toBeNull();
    await expect(findTabDropTarget(1500, 140)).resolves.toBe('rdp-other');
    await expect(findTabDropTarget(1500, 300)).resolves.toBe('rdp-other');
    await expect(findTabDropTarget(1500, 950)).resolves.toBeNull();

    await sendTabToWindow('rdp-other', 'connection-9', 'tab-7');
    expect(mocks.emitTo).toHaveBeenCalledWith('rdp-other', 'rdp:attach-tab', {
      connectionId: 'connection-9', sourceLabel: 'rdp-detached-test', sourceTabKey: 'tab-7',
    });
  });

  it('maps client drop coordinates into the same Tauri outerPosition space used for hit testing', async () => {
    const point = await dropPointFromClient(40, 20); // outer(1000,200)/scale(2) + client = (540, 120)
    expect(point).toEqual({ x: 540, y: 120 });
    mocks.getAllWindows.mockResolvedValue([
      win('rdp-detached-test', 1000, 200, 1280, 800, 2),
      win('rdp-neighbor', 1000, 200, 1280, 800, 2),
    ]);
    expect(await findTabDropTarget(1100, 220)).toBe('rdp-neighbor');
    expect(await findTabDropTarget(1100, 220, ['rdp-neighbor'])).toBeNull();
  });

  it('reuses an existing shared session host via targeted event with retry and skips creating when absent', async () => {
    vi.useFakeTimers();
    try {
      mocks.getAllWindows.mockResolvedValue([win('main', 0, 0)]);
      await expect(openInExistingSessionHost('conn-a', 'req-1')).resolves.toBe(false);
      expect(mocks.emitTo).not.toHaveBeenCalledWith(SESSION_HOST_LABEL, expect.any(String), expect.anything());

      const host = win(SESSION_HOST_LABEL, 300, 200);
      mocks.getAllWindows.mockResolvedValue([win('main', 0, 0), host]);
      await expect(openInExistingSessionHost('conn-a', 'req-1')).resolves.toBe(true);
      expect(mocks.emitTo).toHaveBeenCalledWith(SESSION_HOST_LABEL, 'rdp:open-session-tab', { connectionId: 'conn-a', requestId: 'req-1' });
      expect(host.show).toHaveBeenCalled();
      expect(host.setFocus).toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1300);
      // Initial emit + 3 boot-covering retries, all sharing the same dedupe requestId.
      const calls = mocks.emitTo.mock.calls.filter((c) => c[0] === SESSION_HOST_LABEL && c[1] === 'rdp:open-session-tab');
      expect(calls).toHaveLength(4);
    } finally {
      vi.useRealTimers();
    }
  });
});
