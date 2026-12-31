import { afterEach, describe, expect, it, vi } from 'vitest';

const { showMock, setFocusMock, ignoreCursorMock } = vi.hoisted(() => ({
  showMock: vi.fn(() => Promise.resolve()),
  setFocusMock: vi.fn(() => Promise.resolve()),
  ignoreCursorMock: vi.fn(() => Promise.resolve()),
}));

vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: vi.fn(() => ({ label: 'main', show: showMock, setFocus: setFocusMock })),
}));

import { getCurrentWindow } from '@tauri-apps/api/window';
import { currentNativeWindow, revealDetachedWindowAfterMount, revealMainWindowAfterMount } from './nativeWindow';

describe('revealMainWindowAfterMount', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  });

  it('does nothing outside the Tauri runtime', () => {
    vi.useFakeTimers();
    expect(revealMainWindowAfterMount()).toBeUndefined();
    vi.runAllTimers();
    expect(showMock).not.toHaveBeenCalled();
  });

  it('shows and focuses only the main window after the mount delay', async () => {
    vi.useFakeTimers();
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = { metadata: {} };
    const cleanup = revealMainWindowAfterMount();
    expect(showMock).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60);
    expect(showMock).toHaveBeenCalledTimes(1);
    expect(setFocusMock).toHaveBeenCalledTimes(1);
    cleanup?.();
  });

  it('skips detached RDP windows', () => {
    vi.useFakeTimers();
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = { metadata: {} };
    vi.mocked(getCurrentWindow).mockReturnValueOnce({ label: 'rdp-abc', show: showMock, setFocus: setFocusMock } as never);
    expect(revealMainWindowAfterMount()).toBeUndefined();
    vi.runAllTimers();
    expect(showMock).not.toHaveBeenCalled();
  });

  it('reveals detached windows after mount, focusing only non-tearoff windows', async () => {
    showMock.mockClear();
    setFocusMock.mockClear();
    vi.useFakeTimers();
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = { metadata: {} };
    vi.mocked(getCurrentWindow).mockReturnValue({ label: 'rdp-detached-normal', show: showMock, setFocus: setFocusMock } as never);
    const cleanupNormal = revealDetachedWindowAfterMount(false);
    expect(showMock).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60);
    expect(showMock).toHaveBeenCalledTimes(1);
    expect(setFocusMock).toHaveBeenCalledTimes(1);
    cleanupNormal?.();

    showMock.mockClear();
    setFocusMock.mockClear();
    ignoreCursorMock.mockClear();
    vi.mocked(getCurrentWindow).mockReturnValue({ label: 'rdp-detached-tearoff', show: showMock, setFocus: setFocusMock, setIgnoreCursorEvents: ignoreCursorMock } as never);
    const cleanupTearoff = revealDetachedWindowAfterMount(true);
    await vi.advanceTimersByTimeAsync(60);
    expect(showMock).toHaveBeenCalledTimes(1);
    expect(setFocusMock).not.toHaveBeenCalled();
    expect(ignoreCursorMock).toHaveBeenCalledWith(true);
    cleanupTearoff?.();
  });

  it('returns a referentially stable window handle for repeated lookups', () => {
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = { metadata: {} };
    vi.mocked(getCurrentWindow).mockReturnValue({ label: 'rdp-stable', show: showMock, setFocus: setFocusMock } as never);
    const first = currentNativeWindow();
    const second = currentNativeWindow();
    expect(first).not.toBeNull();
    expect(second).toBe(first);
    expect(vi.mocked(getCurrentWindow).mock.calls.filter((_, i, arr) => i === arr.length - 1).length).toBeGreaterThan(0);
  });
});
