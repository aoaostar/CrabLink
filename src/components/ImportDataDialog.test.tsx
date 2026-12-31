import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { desktopApi, type OneRemotePreview } from '@/api';
import { notify } from '@/lib/notify';
import ImportDataDialog from './ImportDataDialog';

vi.mock('@/lib/notify', () => ({
  notify: {
    success: vi.fn(),
    info: vi.fn(),
    warning: vi.fn(),
    error: vi.fn(),
  },
}));

const previewFixture: OneRemotePreview = {
  path: 'C:\\Users\\Pluto\\AppData\\Roaming\\1Remote\\1Remote.db',
  defaultPath: 'C:\\Users\\Pluto\\AppData\\Roaming\\1Remote\\1Remote.db',
  ignoredNonRdp: 3,
  items: [
    { sourceId: 's1', name: '财务生产机', host: '10.0.0.1', port: 3389, username: 'admin', tags: ['财务'], hasPassword: true, nameConflict: false, passwordWarning: null, invalidReason: null },
    { sourceId: 's2', name: '同名生产机', host: '10.0.0.2', port: 3389, username: 'ops', tags: [], hasPassword: true, nameConflict: true, passwordWarning: null, invalidReason: null },
    { sourceId: 's3', name: '坏端口主机', host: '10.0.0.3', port: 0, username: 'ops', tags: [], hasPassword: false, nameConflict: false, passwordWarning: null, invalidReason: 'RDP 端口必须在 1-65535 之间' },
  ],
};

describe('ImportDataDialog 1Remote import', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.mocked(notify.success).mockReset();
  });

  it('previews 1Remote records, lets user toggle selection, imports selected and refreshes list', async () => {
    vi.spyOn(desktopApi, 'previewOneRemote').mockResolvedValue(previewFixture);
    const importMock = vi.spyOn(desktopApi, 'importOneRemote').mockResolvedValue({
      imported: 1,
      failed: [],
      passwordFailed: [],
      ignoredNonRdp: 3,
      created: [],
    });
    const onImported = vi.fn();
    const user = userEvent.setup();

    render(
      <ImportDataDialog
        open
        onOpenChange={() => {}}
        onImported={onImported}
      />,
    );

    expect(screen.getByRole('dialog')).toHaveTextContent('数据导入与备份');
    expect(screen.getByText('从 1Remote 导入')).toBeVisible();
    await user.click(screen.getByRole('button', { name: '读取预览' }));

    expect(await screen.findByText('坏端口主机')).toBeVisible();
    expect(screen.getByText(/共 3 条 RDP 记录（已选 2 条）/)).toBeInTheDocument();
    expect(screen.getByText(/1 条同名记录将自动重命名/)).toBeVisible();
    expect(screen.getByRole('checkbox', { name: '选择导入 坏端口主机' })).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByRole('button', { name: '导入所选 (2)' })).toBeEnabled();

    // Unselect first item -> only s2 selected
    await user.click(screen.getByRole('checkbox', { name: '选择导入 财务生产机' }));
    const importButton = screen.getByRole('button', { name: '导入所选 (1)' });
    await user.click(importButton);

    await waitFor(() => expect(importMock).toHaveBeenCalledWith(previewFixture.path, ['s2']));
    await waitFor(() => expect(onImported).toHaveBeenCalledTimes(1));
    expect(notify.success).toHaveBeenCalledWith('已从 1Remote 导入 1 条 RDP 连接');
    expect(await screen.findByText('上次导入结果：成功新增 1 条')).toBeVisible();
  });

  it('shows error alert when preview fails and does not call import', async () => {
    vi.spyOn(desktopApi, 'previewOneRemote').mockRejectedValue({ message: '找不到 1Remote 数据库文件' });
    const importMock = vi.spyOn(desktopApi, 'importOneRemote');
    const user = userEvent.setup();

    render(
      <ImportDataDialog
        open
        onOpenChange={() => {}}
      />,
    );

    await user.click(screen.getByRole('button', { name: '读取预览' }));
    expect(await screen.findByText('1Remote 导入操作失败')).toBeVisible();
    expect(screen.getByText('找不到 1Remote 数据库文件')).toBeVisible();
    expect(importMock).not.toHaveBeenCalled();
  });
});
