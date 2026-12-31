import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import DragChipWindow from './DragChipWindow';

const mocks = vi.hoisted(() => ({
  onAdopt: null as null | ((payload: { connectionId: string; sessionId?: string; sourceLabel: string; handoffId?: string; targetLabel?: string }) => void),
  chipLabelListener: null as null | ((event: { payload: { label: string; text: string } }) => void),
  notifyAdoptAck: vi.fn(async (..._args: unknown[]) => undefined),
  setIgnoreCursor: vi.fn(async (_v: boolean) => undefined),
  setSkipTaskbar: vi.fn(async (_v: boolean) => undefined),
  setAlwaysOnTop: vi.fn(async (_v: boolean) => undefined),
  setFocus: vi.fn(async () => undefined),
}));

vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async (_event: string, cb: (event: { payload: { label: string; text: string } }) => void) => {
    mocks.chipLabelListener = cb;
    return () => undefined;
  }),
}));
vi.mock('../nativeWindow', () => ({
  currentNativeWindow: () => ({
    label: 'rdp-chip-window1',
    setIgnoreCursorEvents: mocks.setIgnoreCursor,
    setSkipTaskbar: mocks.setSkipTaskbar,
    setAlwaysOnTop: mocks.setAlwaysOnTop,
    setFocus: mocks.setFocus,
  }),
}));
vi.mock('../nativeDocking', () => ({
  acquireDragChipWindow: vi.fn(async () => 'rdp-chip-next'),
  notifyAdoptAck: mocks.notifyAdoptAck,
  onAdoptSessionRequested: (handler: NonNullable<typeof mocks.onAdopt>) => {
    mocks.onAdopt = handler;
    return Promise.resolve(() => undefined);
  },
}));
vi.mock('./DetachedSessionWindow', () => ({
  default: ({ id, initialSessionId }: { id: string; initialSessionId?: string }) => (
    <div data-testid="adopted-session">{id} · {initialSessionId}</div>
  ),
}));

describe('DragChipWindow pre-warmed preview and in-place adoption', () => {
  beforeEach(() => {
    window.history.replaceState(null, '', '/index.html?chipPool=1&chipLabel=' + encodeURIComponent('初始服务器'));
    mocks.onAdopt = null;
    mocks.chipLabelListener = null;
    mocks.notifyAdoptAck.mockClear();
    mocks.setIgnoreCursor.mockClear();
    mocks.setSkipTaskbar.mockClear();
    mocks.setAlwaysOnTop.mockClear();
  });

  afterEach(() => {
    cleanup();
  });

  it('renders lightweight label from query and updates via chip-label event filtered by window label', async () => {
    render(<DragChipWindow />);
    expect(screen.getByText('初始服务器')).toBeVisible();
    expect(screen.getByText('松手拆出')).toBeVisible();

    await waitFor(() => expect(mocks.chipLabelListener).not.toBeNull());
    act(() => { mocks.chipLabelListener?.({ payload: { label: 'rdp-chip-other', text: '别的窗口' } }); });
    expect(screen.queryByText('别的窗口')).toBeNull();

    act(() => { mocks.chipLabelListener?.({ payload: { label: 'rdp-chip-window1', text: '新拖出的会话' } }); });
    expect(screen.getByText('新拖出的会话')).toBeVisible();
  });

  it('adopts in place: restores chrome, replaces chipPool URL marker and acks source without remounting chip card', async () => {
    render(<DragChipWindow />);
    await waitFor(() => expect(mocks.onAdopt).not.toBeNull());

    await act(async () => {
      mocks.onAdopt?.({
        connectionId: 'conn-42',
        sessionId: 'sess-42',
        sourceLabel: 'main',
        handoffId: 'handoff-42',
        targetLabel: 'rdp-chip-window1',
      });
    });

    expect(await screen.findByTestId('adopted-session')).toHaveTextContent('conn-42 · sess-42');
    expect(window.location.search).toContain('detached=conn-42');
    expect(window.location.search).not.toContain('chipPool=1');
    await waitFor(() => expect(mocks.notifyAdoptAck).toHaveBeenCalledWith('main', 'handoff-42'));
    expect(mocks.setIgnoreCursor).toHaveBeenCalledWith(false);
    expect(mocks.setSkipTaskbar).toHaveBeenCalledWith(false);
    expect(mocks.setAlwaysOnTop).toHaveBeenCalledWith(false);

    // Duplicate retry for the same handoff only repeats ACK, never resets the adopted view.
    await act(async () => {
      mocks.onAdopt?.({ connectionId: 'conn-42', sessionId: 'sess-42', sourceLabel: 'main', handoffId: 'handoff-42' });
    });
    expect(screen.getByTestId('adopted-session')).toHaveTextContent('conn-42 · sess-42');
  });
});
