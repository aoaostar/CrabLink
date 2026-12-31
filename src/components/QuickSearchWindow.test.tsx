import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { desktopApi, type Connection } from '@/api';
import { openInExistingSessionHost } from '../nativeDocking';
import QuickSearchWindow from './QuickSearchWindow';

const hideMock = vi.fn().mockResolvedValue(undefined);
const showMock = vi.fn().mockResolvedValue(undefined);
const setFocusMock = vi.fn().mockResolvedValue(undefined);

vi.mock('../nativeWindow', () => ({
  currentNativeWindow: () => ({
    label: 'quick-search',
    hide: hideMock,
    show: showMock,
    setFocus: setFocusMock,
    isVisible: vi.fn().mockResolvedValue(true),
  }),
}));

vi.mock('../nativeDocking', () => ({
  openInExistingSessionHost: vi.fn().mockResolvedValue(true),
}));

const fixture: Connection[] = [
  {
    id: 'c1', name: '长沙 - 测试环境', protocol: 'rdp', host: '192.168.60.228', port: 3389,
    username: 'administrator', tags: ['测试环境', 'farm'], description: '',
    has_password: true, server_key_fingerprint: null, width: 1920, height: 1080, scale_factor: 100,
    dynamic_resolution: true, clipboard: true, last_used_at: '2026-12-31T01:00:00Z',
    created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z',
  },
  {
    id: 'c2', name: 'Hub - 云班级', protocol: 'rdp', host: '192.168.60.233', port: 3389,
    username: 'admin', tags: ['云班级', 'farm'], description: '',
    has_password: true, server_key_fingerprint: null, width: 1920, height: 1080, scale_factor: 100,
    dynamic_resolution: true, clipboard: true, last_used_at: null,
    created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z',
  },
];

describe('QuickSearchWindow', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.restoreAllMocks();
    hideMock.mockClear();
    vi.mocked(openInExistingSessionHost).mockClear();
    vi.spyOn(desktopApi, 'list').mockResolvedValue(fixture);
  });

  it('filters by keyword and launches on Enter via default session host then hides', async () => {
    vi.spyOn(desktopApi, 'detachRdp').mockResolvedValue('rdp-session-host');
    render(<QuickSearchWindow />);
    const input = await screen.findByLabelText('快速搜索连接');
    expect(await screen.findByText('长沙 - 测试环境')).toBeVisible();

    fireEvent.change(input, { target: { value: '60.233' } });
    expect(screen.queryByText('长沙 - 测试环境')).toBeNull();
    expect(screen.getByText('Hub - 云班级')).toBeVisible();

    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(openInExistingSessionHost).toHaveBeenCalledWith('c2'));
    await waitFor(() => expect(hideMock).toHaveBeenCalled());
  });

  it('supports #tag completion with Tab and Shift+Enter opens in main window', async () => {
    vi.spyOn(desktopApi, 'openConnectionInMainWindow').mockResolvedValue(undefined);
    render(<QuickSearchWindow />);
    const input = (await screen.findByLabelText('快速搜索连接')) as HTMLInputElement;

    fireEvent.change(input, { target: { value: '#测' } });
    fireEvent.keyDown(input, { key: 'Tab' });
    expect(input.value).toBe('#测试环境 ');
    expect(screen.getByText('长沙 - 测试环境')).toBeVisible();

    fireEvent.keyDown(input, { key: 'Enter', shiftKey: true });
    await waitFor(() => expect(desktopApi.openConnectionInMainWindow).toHaveBeenCalledWith('c1'));
  });

  it('hides window on Escape', async () => {
    render(<QuickSearchWindow />);
    const input = await screen.findByLabelText('快速搜索连接');
    fireEvent.keyDown(input, { key: 'Escape' });
    await waitFor(() => expect(hideMock).toHaveBeenCalled());
  });
});
