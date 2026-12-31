import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { desktopApi, type Connection } from '@/api';
import { notify } from '@/lib/notify';
import ConnectionTable from './ConnectionTable';
import SettingsDialog from './SettingsDialog';
import { DEFAULT_DESKTOP_SETTINGS } from '@/lib/settings';

vi.mock('@/lib/notify', () => ({
  notify: { success: vi.fn(), info: vi.fn(), warning: vi.fn(), error: vi.fn() },
}));

const connection: Connection = {
  id: 'conn-1', name: '生产测试机', protocol: 'rdp', host: '10.0.0.8', port: 3389,
  username: 'admin', tags: ['生产'], description: '',
  has_password: true, server_key_fingerprint: null, width: 1920, height: 1080, scale_factor: 100,
  dynamic_resolution: true, clipboard: true, last_used_at: null,
  created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z',
};

const noop = () => undefined;

function renderTable(items: Connection[] = [connection]) {
  return render(
    <ConnectionTable
      filtered={items}
      totalCount={items.length}
      loading={false}
      filterKey=""
      searchQuery=""
      pinnedTags={[]}
      availableTags={[]}
      onOpen={noop}
      onOpenMain={noop}
      onDetach={noop}
      onCopy={noop}
      onEdit={noop}
      onDelete={noop}
      onFilterTag={noop}
      onTogglePinTag={noop}
      onSaveInline={async () => true}
      onRenameTag={noop}
      onDeleteTag={noop}
      onBatchOpen={noop}
      onBatchDelete={noop}
      onBatchUpdateTags={noop}
      onCreateConnection={noop}
      onImportData={noop}
    />,
  );
}

describe('ConnectionTable connectivity badge', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
  });

  it('shows reachable latency badge without toast notification', async () => {
    vi.spyOn(desktopApi, 'testConnectivity').mockResolvedValue({ reachable: true, latencyMs: 12.6, error: null });
    renderTable();

    fireEvent.contextMenu(screen.getByText('生产测试机').closest('tr')!);
    const item = await screen.findByRole('menuitem', { name: /测试连通性/ });
    fireEvent.click(item);

    expect(await screen.findByLabelText('可达 13 ms')).toBeVisible();
    expect(notify.success).not.toHaveBeenCalled();
    expect(notify.warning).not.toHaveBeenCalled();
    expect(notify.error).not.toHaveBeenCalled();
  });

  it('shows unreachable badge with reason tooltip on failure', async () => {
    vi.spyOn(desktopApi, 'testConnectivity').mockResolvedValue({ reachable: false, latencyMs: null, error: '连接超时' });
    renderTable();

    fireEvent.contextMenu(screen.getByText('生产测试机').closest('tr')!);
    fireEvent.click(await screen.findByRole('menuitem', { name: /测试连通性/ }));

    const badge = await screen.findByLabelText('不可达：连接超时');
    expect(badge).toHaveAttribute('title', expect.stringContaining('连接超时'));
    expect(notify.warning).not.toHaveBeenCalled();
  });

  it('supports multi-select batch connectivity test with per-row badges and no notifications', async () => {
    const second: Connection = { ...connection, id: 'conn-2', name: '备用生产机', host: '10.0.0.9' };
    const third: Connection = { ...connection, id: 'conn-3', name: '离线机', host: '10.0.0.10' };
    vi.spyOn(desktopApi, 'testConnectivity')
      .mockImplementation(async (host: string) => (
        host === '10.0.0.10'
          ? { reachable: false, latencyMs: null, error: '连接超时' }
          : { reachable: true, latencyMs: 20, error: null }
      ));
    const user = userEvent.setup();
    renderTable([connection, second, third]);

    await user.click(screen.getByLabelText('全选当前页连接'));
    expect(screen.getByText('已选 3 项')).toBeVisible();

    await user.click(screen.getByRole('button', { name: '批量测试连通性' }));

    await waitFor(() => expect(screen.getAllByLabelText(/^可达 \d+ ms$/)).toHaveLength(2));
    expect(await screen.findByLabelText('不可达：连接超时')).toBeVisible();
    expect(desktopApi.testConnectivity).toHaveBeenCalledTimes(3);
    expect(notify.success).not.toHaveBeenCalled();
    expect(notify.warning).not.toHaveBeenCalled();
    expect(notify.error).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.getByRole('button', { name: '批量测试连通性' })).toBeEnabled());
  });
});

describe('SettingsDialog global shortcut configuration', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(desktopApi, 'getUpdateConfig').mockResolvedValue({ enabled: true, intervalHours: 4 });
  });

  it('defaults to disabled when unset, records a key combo and can clear it back to disabled', async () => {
    vi.spyOn(desktopApi, 'getQuickSearchShortcut').mockResolvedValue(null);
    const setSpy = vi.spyOn(desktopApi, 'setQuickSearchShortcut')
      .mockResolvedValueOnce('Alt+Space')
      .mockResolvedValueOnce(null);

    render(
      <SettingsDialog
        open
        onOpenChange={noop}
        settings={DEFAULT_DESKTOP_SETTINGS}
        onUpdate={noop}
        themeMode="dark"
        onThemeModeChange={noop}
      />,
    );

    const input = (await screen.findByLabelText('快速搜索全局快捷键')) as HTMLInputElement;
    await waitFor(() => expect(input.value).toBe(''));
    expect(input.placeholder).toContain('未启用');

    input.focus();
    fireEvent.keyDown(input, { key: ' ', code: 'Space', altKey: true });
    await waitFor(() => expect(setSpy).toHaveBeenNthCalledWith(1, 'Alt+Space'));
    await waitFor(() => expect(input.value).toBe('Alt + Space'));

    fireEvent.click(screen.getByRole('button', { name: '清除（不启用）' }));
    await waitFor(() => expect(setSpy).toHaveBeenNthCalledWith(2, null));
    await waitFor(() => expect(input.value).toBe(''));
  });
});
