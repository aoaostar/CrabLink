import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { desktopApi, type Connection } from '../api';
import ConnectionEditor from './ConnectionEditor';

const created: Connection = {
  id: '1', name: '测试服务器', protocol: 'rdp', host: '127.0.0.1', port: 3389, username: 'test', tags: [], description: '',
  has_password: false, server_key_fingerprint: null, width: 1920, height: 1080, scale_factor: 100,
  dynamic_resolution: true, clipboard: true, last_used_at: null, created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
};

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('desktop ConnectionEditor', () => {
  it('omits the removed fields, saves password input, and applies default display values', async () => {
    const create = vi.spyOn(desktopApi, 'create').mockResolvedValue(created);
    const saved = vi.fn();
    const user = userEvent.setup();
    render(<ConnectionEditor onClose={() => undefined} onSaved={saved} />);

    for (const label of ['域名', '初始宽度', '初始高度', '显示缩放 %', '动态分辨率', '启用文本剪贴板', '分组', '备注', '收藏连接']) {
      expect(screen.queryByText(label)).toBeNull();
    }
    expect(screen.queryByText(/系统凭据库/)).toBeNull();

    await user.type(screen.getByPlaceholderText('例如：个人 Windows'), ' 测试服务器 ');
    await user.type(screen.getByPlaceholderText('server.local 或 IP 地址'), '127.0.0.1');
    await user.type(screen.getByPlaceholderText(/user 或/), 'test');
    await user.type(screen.getByLabelText(/RDP 密码/), 'NewSecret!');
    const tagInput = screen.getByLabelText('标签');
    await user.type(tagInput, '生产{Enter}');
    await user.type(tagInput, 'Windows, 财务');
    await user.click(screen.getByRole('button', { name: '保存连接' }));

    await waitFor(() => expect(create).toHaveBeenCalled());
    expect(create.mock.calls[0][0]).toMatchObject({
      name: '测试服务器', protocol: 'rdp', host: '127.0.0.1', port: 3389, username: 'test', password: 'NewSecret!',
      width: 1920, height: 1080, scaleFactor: 100, dynamicResolution: true, clipboard: true,
      tags: ['生产', 'Windows', '财务'], description: '',
    });
    expect(create.mock.calls[0][0]).not.toHaveProperty('groupName');
    expect(create.mock.calls[0][0]).not.toHaveProperty('favorite');
    expect(saved).toHaveBeenCalled();
  });

  it('loads a database password, reveals and copies it, and preserves hidden fields when updating', async () => {
    const existing: Connection = {
      ...created, id: 'saved-1', has_password: true, tags: ['生产'], description: '保留备注',
      width: 2560, height: 1440, scale_factor: 125, dynamic_resolution: false, clipboard: false,
    };
    vi.spyOn(desktopApi, 'getPassword').mockResolvedValue('Db#Secret');
    const update = vi.spyOn(desktopApi, 'update').mockResolvedValue(existing);
    const user = userEvent.setup();
    const writeText = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue(undefined);
    render(<ConnectionEditor connection={existing} onClose={() => undefined} onSaved={() => undefined} />);

    const passwordInput = screen.getByLabelText(/RDP 密码/) as HTMLInputElement;
    await waitFor(() => expect(passwordInput.value).toBe('Db#Secret'));
    expect(passwordInput.type).toBe('password');

    await user.click(screen.getByRole('button', { name: '显示密码' }));
    expect(passwordInput.type).toBe('text');
    await user.click(screen.getByRole('button', { name: '复制密码' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('Db#Secret'));

    await user.type(screen.getByLabelText('标签'), '运维');
    await user.click(screen.getByRole('button', { name: '保存连接' }));
    await waitFor(() => expect(update).toHaveBeenCalledTimes(1));
    expect(update.mock.calls[0][0]).toBe('saved-1');
    expect(update.mock.calls[0][1]).toMatchObject({
      password: 'Db#Secret', tags: ['生产', '运维'], description: '保留备注',
      width: 2560, height: 1440, scaleFactor: 125, dynamicResolution: false, clipboard: false,
    });
  });

  it('supports clearing a saved password with undo and submits clearPassword when confirmed', async () => {
    const existing: Connection = { ...created, has_password: true };
    vi.spyOn(desktopApi, 'getPassword').mockResolvedValue('OriginalPass');
    const update = vi.spyOn(desktopApi, 'update').mockResolvedValue({ ...existing, has_password: false });
    const user = userEvent.setup();
    render(<ConnectionEditor connection={existing} onClose={() => undefined} onSaved={() => undefined} />);

    const passwordInput = screen.getByLabelText(/RDP 密码/) as HTMLInputElement;
    await waitFor(() => expect(passwordInput.value).toBe('OriginalPass'));
    await user.click(screen.getByRole('button', { name: '清除密码' }));
    expect(screen.getByText('保存后将删除数据库中已保存的密码')).toBeVisible();

    await user.click(screen.getByRole('button', { name: '撤销' }));
    expect(passwordInput.value).toBe('OriginalPass');

    await user.click(screen.getByRole('button', { name: '清除密码' }));
    await user.click(screen.getByRole('button', { name: '保存连接' }));
    await waitFor(() => expect(update).toHaveBeenCalledTimes(1));
    expect(update.mock.calls[0][1].clearPassword).toBe(true);
    expect(update.mock.calls[0][1].password).toBeUndefined();
  });

  it('blocks saving when the stored password cannot be loaded so it is not accidentally erased', async () => {
    const existing: Connection = { ...created, has_password: true };
    vi.spyOn(desktopApi, 'getPassword').mockRejectedValue('密钥损坏');
    const update = vi.spyOn(desktopApi, 'update');
    const user = userEvent.setup();
    render(<ConnectionEditor connection={existing} onClose={() => undefined} onSaved={() => undefined} />);

    expect(await screen.findByText('无法读取已保存密码')).toBeVisible();
    await user.click(screen.getByRole('button', { name: '保存连接' }));
    expect(update).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: '重试' })).toBeVisible();
  });

  it('closes on outside click or Escape, but keeps the dialog open while saving', async () => {
    const onClose = vi.fn();
    const user = userEvent.setup();
    const { unmount } = render(<ConnectionEditor onClose={onClose} onSaved={() => undefined} />);

    // 点击弹窗内部空白/输入框不关闭
    await user.click(screen.getByLabelText('连接名称 *'));
    expect(onClose).not.toHaveBeenCalled();

    const overlay = document.querySelector('[data-slot="dialog-overlay"]') as HTMLElement;
    expect(overlay).toBeTruthy();
    await user.click(overlay);
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    unmount();

    // 保存进行中时点击外部不关闭
    vi.spyOn(desktopApi, 'create').mockReturnValue(new Promise(() => undefined));
    const onCloseWhileSaving = vi.fn();
    const { unmount: unmountSaving } = render(<ConnectionEditor onClose={onCloseWhileSaving} onSaved={() => undefined} />);
    await user.type(screen.getByLabelText(/连接名称/), '测试机');
    await user.type(screen.getByLabelText(/主机地址/), '127.0.0.1');
    await user.type(screen.getByLabelText(/登录账号/), 'ops');
    await user.click(screen.getByRole('button', { name: '保存连接' }));
    await waitFor(() => expect(screen.getByRole('button', { name: '保存连接' })).toBeDisabled());
    await user.click(document.querySelector('[data-slot="dialog-overlay"]') as HTMLElement);
    await user.keyboard('{Escape}');
    expect(onCloseWhileSaving).not.toHaveBeenCalled();
    unmountSaving();
  });
});
