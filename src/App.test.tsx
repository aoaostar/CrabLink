import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { act } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DESKTOP_SETTINGS_KEY } from '@/lib/settings';
import { COLUMN_WIDTHS_KEY } from './components/ConnectionTable';
import App from './App';
import { desktopApi, type Connection } from './api';

const eventBus = vi.hoisted(() => {
  const handlers = new Map<string, Set<(payload: unknown) => void>>();
  return {
    handlers,
    emit(event: string, payload: unknown) {
      handlers.get(event)?.forEach((handler) => handler(payload));
    },
    reset() { handlers.clear(); },
  };
});

vi.mock('@tauri-apps/api/event', () => ({
  emitTo: vi.fn(async () => undefined),
  listen: vi.fn(async (event: string, callback: (event: { payload: unknown }) => void) => {
    let set = eventBus.handlers.get(event);
    if (!set) { set = new Set(); eventBus.handlers.set(event, set); }
    const entry = (payload: unknown) => callback({ payload });
    set.add(entry);
    return () => { set.delete(entry); };
  }),
}));

const openInExistingSessionHostMock = vi.hoisted(() => vi.fn(async (_id: string) => false));
vi.mock('./nativeDocking', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./nativeDocking')>()),
  openInExistingSessionHost: openInExistingSessionHostMock,
}));

const connection: Connection = {
  id: 'connection-1', name: '测试服务器', protocol: 'rdp', host: '127.0.0.1', port: 3389,
  username: 'test', tags: [], description: '', has_password: true,
  server_key_fingerprint: null, width: 1280, height: 720, scale_factor: 100,
  dynamic_resolution: true, clipboard: true, last_used_at: null,
  created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
};

describe('desktop workspace sessions', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
    eventBus.reset();
    openInExistingSessionHostMock.mockReset().mockResolvedValue(false);
    Object.defineProperty(globalThis.crypto, 'randomUUID', {
      configurable: true,
      value: () => Math.random().toString(36).slice(2),
    });
  });

  it('opens independent tabs for the same connection and closes only the selected tab', async () => {
    localStorage.setItem(DESKTOP_SETTINGS_KEY, JSON.stringify({ defaultOpenDetached: false }));
    vi.spyOn(desktopApi, 'list').mockResolvedValue([connection]);
    const prepare = vi.spyOn(desktopApi, 'prepareRdp').mockReturnValue(new Promise(() => undefined));
    const randomUUID = vi.fn().mockReturnValueOnce('session-1').mockReturnValueOnce('session-2');
    Object.defineProperty(globalThis.crypto, 'randomUUID', { configurable: true, value: randomUUID });
    const user = userEvent.setup();
    render(<App />);

    await user.click(await screen.findByRole('button', { name: '打开 测试服务器' }));
    expect(await screen.findAllByRole('button', { name: '关闭 测试服务器' })).toHaveLength(1);

    await user.click(screen.getByRole('button', { name: '连接列表' }));
    await user.click(screen.getByRole('button', { name: '打开 测试服务器' }));
    expect(await screen.findAllByRole('button', { name: '关闭 测试服务器' })).toHaveLength(2);
    expect(randomUUID).toHaveBeenCalledTimes(2);

    await user.click(screen.getAllByRole('button', { name: '关闭 测试服务器' })[0]);
    expect(screen.getAllByRole('button', { name: '关闭 测试服务器' })).toHaveLength(1);
    await waitFor(() => expect(prepare).toHaveBeenCalledWith('connection-1'));
    expect(screen.queryByRole('button', { name: '开始 RDP 会话' })).toBeNull();
  });

  it('opens a connection in a native detached window from the row context menu', async () => {
    vi.spyOn(desktopApi, 'list').mockResolvedValue([connection]);
    const detach = vi.spyOn(desktopApi, 'detachRdp').mockResolvedValue('rdp-native-1');
    const user = userEvent.setup();
    render(<App />);

    const openButton = await screen.findByRole('button', { name: '打开 测试服务器' });
    expect(openButton).toHaveTextContent('连接');
    expect(screen.queryByRole('button', { name: '独立打开 测试服务器' })).toBeNull();
    expect(screen.queryByRole('button', { name: '复制 测试服务器' })).toBeNull();
    expect(screen.queryByRole('button', { name: '编辑 测试服务器' })).toBeNull();
    expect(screen.queryByRole('button', { name: '删除 测试服务器' })).toBeNull();

    await user.pointer({ keys: '[MouseRight]', target: screen.getByText('测试服务器') });
    expect(await screen.findByRole('menuitem', { name: '独立窗口' })).toBeVisible();
    expect(screen.getByRole('menuitem', { name: '复制' })).toBeVisible();
    expect(screen.getByRole('menuitem', { name: '编辑' })).toBeVisible();
    expect(screen.getByRole('menuitem', { name: '删除' })).toBeVisible();

    await user.click(screen.getByRole('menuitem', { name: '独立窗口' }));
    await waitFor(() => expect(detach).toHaveBeenCalledWith('connection-1'));
    expect(screen.getByText('测试服务器')).toBeVisible();
  });

  it('filters by tag instead of group or favorite and deletes through the alert dialog', async () => {
    const tagged: Connection = { ...connection, id: 'connection-prod', name: '生产服务器', tags: ['生产'] };
    const office: Connection = { ...connection, id: 'connection-office', name: '办公服务器', tags: ['办公'] };
    vi.spyOn(desktopApi, 'list').mockResolvedValue([connection, tagged, office]);
    const remove = vi.spyOn(desktopApi, 'remove').mockResolvedValue(undefined);
    const user = userEvent.setup();
    render(<App />);

    expect(await screen.findByRole('button', { name: '打开 测试服务器' })).toBeVisible();
    expect(screen.getByRole('button', { name: '打开 生产服务器' })).toBeVisible();
    expect(screen.queryByRole('button', { name: /收藏/ })).toBeNull();

    // 多选筛选：先单选「生产」，再追加「办公」，任一命中即显示。
    await user.click(screen.getByRole('button', { name: '标签筛选' }));
    await user.click(await screen.findByRole('checkbox', { name: '筛选标签 生产' }));
    expect(screen.queryByRole('button', { name: '打开 测试服务器' })).toBeNull();
    expect(screen.getByRole('button', { name: '打开 生产服务器' })).toBeVisible();
    expect(screen.queryByRole('button', { name: '打开 办公服务器' })).toBeNull();

    await user.click(screen.getByRole('checkbox', { name: '筛选标签 办公' }));
    expect(screen.getByRole('button', { name: '打开 生产服务器' })).toBeVisible();
    expect(screen.getByRole('button', { name: '打开 办公服务器' })).toBeVisible();
    expect(screen.queryByRole('button', { name: '打开 测试服务器' })).toBeNull();

    await user.click(screen.getByRole('button', { name: '清除多选筛选' }));
    expect(await screen.findByRole('button', { name: '打开 测试服务器' })).toBeVisible();
    await user.keyboard('{Escape}');

    await user.pointer({ keys: '[MouseRight]', target: screen.getByText('测试服务器') });
    await user.click(await screen.findByRole('menuitem', { name: '删除' }));
    expect(await screen.findByRole('alertdialog')).toHaveTextContent('删除“测试服务器”？');
    await user.click(screen.getByRole('button', { name: '删除' }));
    await waitFor(() => expect(remove).toHaveBeenCalledWith('connection-1'));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  });

  it('supports Ctrl+T to create a connection and Ctrl+Tab / Ctrl+W to manage session tabs', async () => {
    localStorage.setItem(DESKTOP_SETTINGS_KEY, JSON.stringify({ defaultOpenDetached: false }));
    const second: Connection = { ...connection, id: 'connection-2', name: '办公终端' };
    vi.spyOn(desktopApi, 'list').mockResolvedValue([connection, second]);
    vi.spyOn(desktopApi, 'prepareRdp').mockReturnValue(new Promise(() => undefined));
    const user = userEvent.setup();
    render(<App />);

    // Ctrl+T 打开新建连接编辑器，Esc 关闭。
    await user.keyboard('{Control>}t{/Control}');
    expect(await screen.findByText('新建 RDP 连接')).toBeVisible();
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByText('新建 RDP 连接')).toBeNull());

    await user.click(await screen.findByRole('button', { name: '打开 测试服务器' }));
    await user.click(screen.getByRole('button', { name: '连接列表' }));
    await user.click(screen.getByRole('button', { name: '打开 办公终端' }));
    expect(await screen.findByRole('button', { name: '关闭 办公终端' })).toBeVisible();

    const activeTabLabel = () => document.querySelector('[data-tab-key].bg-background')?.textContent;
    await waitFor(() => expect(activeTabLabel()).toContain('办公终端'));
    await user.keyboard('{Control>}{Tab}{/Control}');
    await waitFor(() => expect(activeTabLabel()).toContain('测试服务器'));
    await user.keyboard('{Control>}{Tab}{/Control}');
    await waitFor(() => expect(activeTabLabel()).toContain('办公终端'));

    // Ctrl+W 只关闭当前会话标签。
    await user.keyboard('{Control>}w{/Control}');
    await waitFor(() => expect(screen.queryByRole('button', { name: '关闭 办公终端' })).toBeNull());
    expect(screen.getByRole('button', { name: '关闭 测试服务器' })).toBeVisible();
  });

  it('keeps one integrated tab bar and opens new sessions from the plus menu', async () => {
    localStorage.setItem(DESKTOP_SETTINGS_KEY, JSON.stringify({ defaultOpenDetached: false }));
    const second: Connection = { ...connection, id: 'connection-2', name: '办公终端', host: '192.168.1.50' };
    vi.spyOn(desktopApi, 'list').mockResolvedValue([connection, second]);
    vi.spyOn(desktopApi, 'prepareRdp').mockReturnValue(new Promise(() => undefined));
    const user = userEvent.setup();
    const { container } = render(<App />);

    await user.click(await screen.findByRole('button', { name: '打开 测试服务器' }));
    expect(await screen.findByLabelText('RDP 会话标签')).toBeVisible();
    expect(container.querySelectorAll('header')).toHaveLength(1);
    expect(container.querySelector('header')?.className).toContain('h-9');

    await user.click(screen.getByRole('button', { name: '快速打开会话' }));
    const option = await screen.findByRole('button', { name: /办公终端/ });
    await user.click(option);

    expect(await screen.findByRole('button', { name: '关闭 办公终端' })).toBeVisible();
    expect(screen.getByRole('button', { name: '关闭 测试服务器' })).toBeVisible();
  });

  it('keeps the toolbar fixed, pins the action column, and opens detached windows by default when configured', async () => {
    vi.spyOn(desktopApi, 'list').mockResolvedValue([connection]);
    const detach = vi.spyOn(desktopApi, 'detachRdp').mockResolvedValue('rdp-native-detached');
    const prepare = vi.spyOn(desktopApi, 'prepareRdp').mockReturnValue(new Promise(() => undefined));
    const user = userEvent.setup();
    render(<App />);

    const actionHead = (await screen.findByText('操作')).closest('th');
    expect(actionHead?.className).toContain('sticky');
    expect(actionHead?.className).toContain('right-0');

    // 默认即开启「默认在独立窗口打开连接」：创建共享独立会话窗口（带 sessionHost 标识），不在主窗口开标签
    await user.click(screen.getByRole('button', { name: '打开 测试服务器' }));
    await waitFor(() => expect(detach).toHaveBeenCalledWith('connection-1', { sessionHost: true }));
    expect(prepare).not.toHaveBeenCalled();

    const openSettings = async () => {
      await user.click(screen.getByRole('button', { name: '设置' }));
      await user.click(await screen.findByRole('menuitem', { name: '偏好设置' }));
    };
    await openSettings();
    const switchControl = await screen.findByRole('switch', { name: '默认在独立窗口打开连接' });
    expect(switchControl).toHaveAttribute('aria-checked', 'true');
    await user.click(switchControl);
    await user.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(localStorage.getItem(DESKTOP_SETTINGS_KEY)).toContain('"defaultOpenDetached":false'));
    await openSettings();
    await user.click(await screen.findByRole('switch', { name: '默认在独立窗口打开连接' }));
    await user.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(localStorage.getItem(DESKTOP_SETTINGS_KEY)).toContain('"defaultOpenDetached":true'));

    await user.click(screen.getByRole('button', { name: '打开 测试服务器' }));
    await waitFor(() => expect(detach).toHaveBeenCalledTimes(2));

    // 共享会话窗口已存在时：只发事件复用该窗口，不再新建 OS 窗口
    openInExistingSessionHostMock.mockResolvedValueOnce(true);
    await user.click(screen.getByRole('button', { name: '打开 测试服务器' }));
    await waitFor(() => expect(openInExistingSessionHostMock).toHaveBeenCalledWith('connection-1'));
    expect(detach).toHaveBeenCalledTimes(2);

    // 右键仍可临时切回主窗口连接
    await user.pointer({ keys: '[MouseRight]', target: screen.getByText('测试服务器') });
    await user.click(await screen.findByRole('menuitem', { name: '在主窗口连接' }));
    expect(await screen.findByRole('button', { name: '关闭 测试服务器' })).toBeVisible();
  });

  it('pins tags into the persistent bar and filters with single-select semantics', async () => {
    const first: Connection = { ...connection, id: 'c-a', name: '财务生产机', tags: ['生产', '财务'] };
    const second: Connection = { ...connection, id: 'c-b', name: '普通生产机', tags: ['生产'] };
    const third: Connection = { ...connection, id: 'c-c', name: '纯财务机', tags: ['财务'] };
    vi.spyOn(desktopApi, 'list').mockResolvedValue([first, second, third]);
    const user = userEvent.setup();
    const firstRender = render(<App />);

    await user.click(await screen.findByRole('button', { name: '管理固定标签' }));
    await user.click(await screen.findByRole('button', { name: '固定标签 生产' }));
    await user.click(await screen.findByRole('button', { name: '固定标签 财务' }));
    await user.keyboard('{Escape}');

    const prodChip = await screen.findByRole('button', { name: '筛选固定标签 生产' });
    const finChip = screen.getByRole('button', { name: '筛选固定标签 财务' });
    await user.click(prodChip);
    expect(screen.getByRole('button', { name: '打开 普通生产机' })).toBeVisible();
    expect(screen.getByRole('button', { name: '打开 财务生产机' })).toBeVisible();
    expect(screen.queryByRole('button', { name: '打开 纯财务机' })).toBeNull();

    // 单选：点「财务」替换「生产」，不要求同时具备两个标签
    await user.click(finChip);
    expect(prodChip).toHaveAttribute('aria-pressed', 'false');
    expect(finChip).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: '打开 财务生产机' })).toBeVisible();
    expect(screen.getByRole('button', { name: '打开 纯财务机' })).toBeVisible();
    expect(screen.queryByRole('button', { name: '打开 普通生产机' })).toBeNull();

    // 模拟重启：固定标签和筛选条件都应恢复
    firstRender.unmount();
    render(<App />);
    const restoredFin = await screen.findByRole('button', { name: '筛选固定标签 财务' });
    expect(restoredFin).toHaveAttribute('aria-pressed', 'true');
    await waitFor(() => expect(screen.queryByRole('button', { name: '打开 普通生产机' })).toBeNull());
    expect(screen.getByRole('button', { name: '打开 纯财务机' })).toBeVisible();

    // 再次点击已选标签可取消筛选
    await user.click(restoredFin);
    await waitFor(() => expect(restoredFin).toHaveAttribute('aria-pressed', 'false'));
    expect(screen.getByRole('button', { name: '打开 普通生产机' })).toBeVisible();

    await user.click(screen.getByRole('button', { name: '筛选固定标签 生产' }));
    await user.click(screen.getByRole('button', { name: '清除标签筛选' }));
    expect(screen.getByRole('button', { name: '打开 纯财务机' })).toBeVisible();
  });

  it('renames inline without touching password and syncs open session tab labels', async () => {
    localStorage.setItem(DESKTOP_SETTINGS_KEY, JSON.stringify({ defaultOpenDetached: false }));
    vi.spyOn(desktopApi, 'list').mockResolvedValue([connection]);
    const prepare = vi.spyOn(desktopApi, 'prepareRdp').mockReturnValue(new Promise(() => undefined));
    const update = vi.spyOn(desktopApi, 'update').mockImplementation(async (id, input) => ({
      ...connection, id, name: input.name, tags: input.tags,
    }));
    const user = userEvent.setup();
    render(<App />);

    await user.click(await screen.findByRole('button', { name: '打开 测试服务器' }));
    expect(await screen.findByRole('button', { name: '关闭 测试服务器' })).toBeVisible();
    await user.click(screen.getByRole('button', { name: '连接列表' }));
    await waitFor(() => expect(prepare).toHaveBeenCalled());

    await user.click(screen.getByRole('button', { name: '重命名 测试服务器' }));
    const input = screen.getByRole('textbox', { name: '重命名 测试服务器' });
    await user.clear(input);
    await user.type(input, '新生产机{Enter}');

    await waitFor(() => expect(update).toHaveBeenCalledTimes(1));
    expect(update.mock.calls[0][1]).toMatchObject({ name: '新生产机' });
    expect('password' in update.mock.calls[0][1]).toBe(false);
    expect('clearPassword' in update.mock.calls[0][1]).toBe(false);
    expect(await screen.findByRole('button', { name: '打开 新生产机' })).toBeVisible();
    expect(screen.getByRole('button', { name: '关闭 新生产机' })).toBeVisible();
  });

  it('edits tags inline via comma/Enter/suggestions/removal and auto-saves', async () => {
    const tagged: Connection = { ...connection, tags: ['生产'] };
    const other: Connection = { ...connection, id: 'c-2', name: '办公机', tags: ['办公'] };
    vi.spyOn(desktopApi, 'list').mockResolvedValue([tagged, other]);
    let currentTags = ['生产'];
    const update = vi.spyOn(desktopApi, 'update').mockImplementation(async (_id, input) => {
      currentTags = input.tags;
      return { ...tagged, tags: currentTags };
    });
    const user = userEvent.setup();
    render(<App />);

    await user.click(await screen.findByRole('button', { name: '编辑标签 测试服务器' }));
    const input = screen.getByRole('textbox', { name: '修改标签 测试服务器' });
    await user.type(input, '财务，');
    await waitFor(() => expect(update).toHaveBeenCalledWith('connection-1', expect.objectContaining({ tags: ['生产', '财务'] })));

    await user.type(input, '测试{Enter}');
    await waitFor(() => expect(update).toHaveBeenCalledWith('connection-1', expect.objectContaining({ tags: ['生产', '财务', '测试'] })));

    await user.click(screen.getByRole('button', { name: '添加已有标签 办公' }));
    await waitFor(() => expect(update).toHaveBeenCalledWith('connection-1', expect.objectContaining({ tags: ['生产', '财务', '测试', '办公'] })));

    await user.click(await screen.findByRole('button', { name: '移除标签 生产' }));
    await waitFor(() => expect(currentTags).not.toContain('生产'));
    expect(update.mock.calls.at(-1)?.[1]).toMatchObject({ tags: expect.not.arrayContaining(['生产']) });
  });

  it('places pinned tags on a dedicated compact row and unpins via right-click menu instead of an x button', async () => {
    const tagged: Connection = { ...connection, tags: ['生产'] };
    vi.spyOn(desktopApi, 'list').mockResolvedValue([tagged]);
    localStorage.setItem(DESKTOP_SETTINGS_KEY, JSON.stringify({ pinnedTags: ['生产'], selectedTags: [], defaultOpenDetached: false, rememberTagFilter: true }));
    const user = userEvent.setup();
    render(<App />);

    const chip = await screen.findByRole('button', { name: '筛选固定标签 生产' });
    expect(chip).toHaveAttribute('aria-pressed', 'false');
    // 不再有胶囊上的 × 按钮，右键也不直接取消固定，而是弹菜单
    expect(screen.queryByLabelText('取消固定标签 生产')).toBeNull();
    expect(screen.queryByText(/固定常用标签后可一键快速筛选/)).toBeNull();
    const bar = screen.getByLabelText('固定标签快捷筛选');
    const mainToolbar = screen.getByRole('button', { name: '设置' }).parentElement as HTMLElement;
    expect(bar.parentElement).not.toBe(mainToolbar);
    expect(mainToolbar.compareDocumentPosition(bar) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(mainToolbar.contains(document.getElementById('desktop-search'))).toBe(true);
    expect(bar.contains(document.getElementById('desktop-search'))).toBe(false);

    await user.pointer({ keys: '[MouseRight]', target: chip });
    const menuItem = await screen.findByRole('menuitem', { name: '取消固定标签 生产' });
    expect(menuItem).toBeVisible();
    // 仅打开右键菜单时仍未取消固定（ContextMenu 模态打开时外部节点会被 inert 隔离，用 hidden 查询）
    expect(screen.getByRole('button', { name: '筛选固定标签 生产', hidden: true })).toBeInTheDocument();
    await user.click(menuItem);
    expect(screen.queryByRole('button', { name: '筛选固定标签 生产' })).toBeNull();
    expect(screen.getByRole('button', { name: '打开 测试服务器' })).toBeVisible();
    await waitFor(() => expect(localStorage.getItem(DESKTOP_SETTINGS_KEY)).toContain('"pinnedTags":[]'));
  });

  it('offers settings dropdown items for preferences, update check, and about dialog', async () => {
    vi.spyOn(desktopApi, 'list').mockResolvedValue([connection]);
    vi.spyOn(desktopApi, 'getAppVersion').mockResolvedValue('1.2.3');
    const checkUpdate = vi.spyOn(desktopApi, 'checkForUpdate').mockResolvedValue({ currentVersion: '1.2.3', version: '1.3.0', body: '新增系统托盘' });
    const user = userEvent.setup();
    render(<App />);

    await user.click(await screen.findByRole('button', { name: '设置' }));
    await user.click(await screen.findByRole('menuitem', { name: '关于 CrabLink' }));
    const aboutDialog = await screen.findByRole('dialog');
    expect(aboutDialog).toHaveTextContent('关于 CrabLink');
    expect(await screen.findByLabelText('当前版本 1.2.3')).toBeVisible();
    await user.click(screen.getByRole('button', { name: '关闭' }));
    await waitFor(() => expect(screen.queryByText('关于 CrabLink')).toBeNull());

    await user.click(screen.getByRole('button', { name: '设置' }));
    await user.click(await screen.findByRole('menuitem', { name: '检查更新' }));
    expect(await screen.findByText('发现新版本 v1.3.0')).toBeVisible();
    expect(checkUpdate).toHaveBeenCalledTimes(1);
  });

  it('opens 导入与备份 dialog from top-level settings menu item alongside 偏好设置', async () => {
    const listSpy = vi.spyOn(desktopApi, 'list').mockResolvedValue([connection]);
    vi.spyOn(desktopApi, 'previewOneRemote').mockResolvedValue({
      path: 'C:\\1Remote.db',
      defaultPath: 'C:\\1Remote.db',
      ignoredNonRdp: 0,
      items: [{ sourceId: 's1', name: '导入机', host: '10.1.1.1', port: 3389, username: 'admin', tags: [], hasPassword: true, nameConflict: false, passwordWarning: null, invalidReason: null }],
    });
    vi.spyOn(desktopApi, 'importOneRemote').mockResolvedValue({ imported: 1, failed: [], passwordFailed: [], ignoredNonRdp: 0, created: [] });
    const user = userEvent.setup();
    render(<App />);

    await user.click(await screen.findByRole('button', { name: '设置' }));
    const menuLabels = (await screen.findAllByRole('menuitem')).map((el) => el.getAttribute('aria-label'));
    expect(menuLabels.slice(0, 2)).toEqual(['偏好设置', '导入与备份']);
    expect(screen.queryByRole('menuitem', { name: '导出备份' })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: '导入备份' })).toBeNull();

    await user.click(screen.getByRole('menuitem', { name: '导入与备份' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('数据导入与备份');
    expect(screen.queryByLabelText('默认在独立窗口打开连接')).toBeNull();

    await user.click(screen.getByRole('button', { name: '读取预览' }));
    await user.click(await screen.findByRole('button', { name: '导入所选 (1)' }));
    await waitFor(() => expect(desktopApi.importOneRemote).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(listSpy.mock.calls.length).toBeGreaterThanOrEqual(2));

    // 合并后的弹窗内可切换到导入备份与导出备份页签
    await user.click(screen.getByRole('tab', { name: '导出备份' }));
    const exportMock = vi.spyOn(desktopApi, 'exportBackup').mockResolvedValue('C:\\backups\\crablink.json');
    await user.click(await screen.findByRole('button', { name: '导出备份文件…' }));
    expect(await screen.findByText('C:\\backups\\crablink.json')).toBeVisible();
    expect(exportMock).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole('tab', { name: '导入备份' }));
    const importBackupMock = vi.spyOn(desktopApi, 'importBackup').mockResolvedValue({ imported: 2, skipped: ['同名机'], failed: [] });
    await user.click(await screen.findByRole('button', { name: '选择备份文件并导入…' }));
    expect(await screen.findByText(/新增 2 个连接，跳过同名 1 个，失败 0 个/)).toBeVisible();
    expect(importBackupMock).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole('button', { name: '关闭' }));
  });

  it('asks whether to exit or minimize to tray on close and honors tray choice', async () => {
    vi.spyOn(desktopApi, 'list').mockResolvedValue([connection]);
    const hideToTray = vi.spyOn(desktopApi, 'hideMainWindowToTray').mockResolvedValue(undefined);
    const quit = vi.spyOn(desktopApi, 'quitApp').mockResolvedValue(undefined);
    const user = userEvent.setup();
    render(<App />);

    // 等监听器注册完成
    await waitFor(() => expect(eventBus.handlers.get('crablink:close-requested')?.size).toBe(1));
    act(() => { eventBus.emit('crablink:close-requested', undefined); });

    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent('关闭主窗口');
    expect(hideToTray).not.toHaveBeenCalled();
    expect(quit).not.toHaveBeenCalled();

    // 取消后不执行动作
    await user.click(screen.getByRole('button', { name: '取消' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(hideToTray).not.toHaveBeenCalled();

    // 最小化到托盘并勾选记住选择
    act(() => { eventBus.emit('crablink:close-requested', undefined); });
    await screen.findByRole('alertdialog');
    await user.click(screen.getByRole('checkbox', { name: '记住本次选择' }));
    await user.click(screen.getByRole('button', { name: '最小化到托盘' }));
    await waitFor(() => expect(hideToTray).toHaveBeenCalledTimes(1));
    expect(quit).not.toHaveBeenCalled();

    // 已记住 tray 后再次关闭直接最小化到托盘，不再弹窗
    act(() => { eventBus.emit('crablink:close-requested', undefined); });
    await waitFor(() => expect(hideToTray).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('resizes table columns by pointer drag and keyboard, persists widths, and resets on double click', async () => {
    vi.spyOn(desktopApi, 'list').mockResolvedValue([connection]);
    render(<App />);

    const handle = await screen.findByRole('separator', { name: '调整标签列宽' });
    expect(handle).toHaveAttribute('aria-valuenow', '240');

    fireEvent.pointerDown(handle, { clientX: 100, button: 0 });
    fireEvent.pointerMove(window, { clientX: 180 });
    fireEvent.pointerUp(window);
    expect(handle).toHaveAttribute('aria-valuenow', '320');
    await waitFor(() => expect(localStorage.getItem(COLUMN_WIDTHS_KEY)).toContain('"tags":320'));

    handle.focus();
    fireEvent.keyDown(handle, { key: 'ArrowLeft' });
    expect(handle).toHaveAttribute('aria-valuenow', '312');

    fireEvent.doubleClick(handle);
    expect(handle).toHaveAttribute('aria-valuenow', '240');

    handle.focus();
    fireEvent.keyDown(handle, { key: 'Home' });
    expect(handle).toHaveAttribute('aria-valuenow', '120');
  });

  it('opens a tag-specific context menu on badge right-click with pin, remove, rename and global delete', async () => {
    const first: Connection = { ...connection, id: 'c-1', name: '生产机A', tags: ['生产', '财务'] };
    const second: Connection = { ...connection, id: 'c-2', name: '生产机B', tags: ['生产'] };
    let listData = [first, second];
    vi.spyOn(desktopApi, 'list').mockImplementation(async () => listData.map((item) => ({ ...item })));
    const update = vi.spyOn(desktopApi, 'update').mockImplementation(async (id, input) => {
      listData = listData.map((item) => (item.id === id ? { ...item, name: input.name, tags: [...input.tags] } : item));
      return listData.find((item) => item.id === id)!;
    });
    const user = userEvent.setup();
    render(<App />);

    await screen.findByRole('button', { name: '打开 生产机A' });
    // 在某个连接标签徽章上右键：弹该标签专属菜单，而非该行的连接菜单
    const firstRowBadges = screen.getAllByText('生产');
    await user.pointer({ keys: '[MouseRight]', target: firstRowBadges[0] });
    expect(await screen.findByRole('menuitem', { name: '固定标签 生产' })).toBeVisible();
    expect(screen.getByRole('menuitem', { name: '重命名标签 生产' })).toBeVisible();
    expect(screen.getByRole('menuitem', { name: '删除标签 生产' })).toBeVisible();
    expect(screen.getByRole('menuitem', { name: '移除当前连接标签 生产' })).toBeVisible();
    expect(screen.queryByRole('menuitem', { name: '独立窗口' })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: '在主窗口连接' })).toBeNull();

    // 固定到常用标签
    await user.click(screen.getByRole('menuitem', { name: '固定标签 生产' }));
    expect(await screen.findByRole('button', { name: '筛选固定标签 生产' })).toBeVisible();

    // 仅从当前连接移除「财务」：只改当前连接
    const financeBadge = screen.getByText('财务');
    await user.pointer({ keys: '[MouseRight]', target: financeBadge });
    await user.click(await screen.findByRole('menuitem', { name: '移除当前连接标签 财务' }));
    await waitFor(() => expect(update).toHaveBeenCalledWith('c-1', expect.objectContaining({ tags: ['生产'] })));
    expect(update).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.queryByText('财务')).toBeNull());

    // 重命名标签（全局，作用于两台连接，且同步固定标签名）
    await user.pointer({ keys: '[MouseRight]', target: screen.getAllByText('生产')[0] });
    await user.click(await screen.findByRole('menuitem', { name: '重命名标签 生产' }));
    const renameInput = await screen.findByRole('textbox', { name: '新标签名称' });
    await user.clear(renameInput);
    await user.type(renameInput, '核心生产');
    await user.click(screen.getByRole('button', { name: '确认重命名' }));
    await waitFor(() => expect(screen.getAllByText('核心生产').length).toBeGreaterThan(0));
    expect(listData.every((item) => item.tags.includes('核心生产') && !item.tags.includes('生产'))).toBe(true);
    expect('password' in update.mock.calls.at(-1)![1]).toBe(false);
    expect(await screen.findByRole('button', { name: '筛选固定标签 核心生产' })).toBeVisible();

    // 删除标签（全局，所有连接移除并取消固定）
    await user.pointer({ keys: '[MouseRight]', target: screen.getAllByText('核心生产')[0] });
    await user.click(await screen.findByRole('menuitem', { name: '删除标签 核心生产' }));
    const alert = await screen.findByRole('alertdialog');
    expect(alert).toHaveTextContent('删除标签“核心生产”？');
    await user.click(screen.getByRole('button', { name: '确认删除标签' }));
    await waitFor(() => expect(listData.every((item) => !item.tags.includes('核心生产'))).toBe(true));
    await waitFor(() => expect(screen.queryByRole('button', { name: '筛选固定标签 核心生产' })).toBeNull());
  });

  it('adds a new zero-count pinned tag via plus button and keeps it across reload', async () => {
    const tagged: Connection = { ...connection, id: 'c-office', name: '办公机', tags: ['办公'] };
    vi.spyOn(desktopApi, 'list').mockResolvedValue([tagged]);
    const user = userEvent.setup();
    const firstRender = render(<App />);

    await user.click(await screen.findByRole('button', { name: '新增常用标签' }));
    await user.type(await screen.findByRole('textbox', { name: '新常用标签名称' }), '临时专线{Enter}');
    const chip = await screen.findByRole('button', { name: '筛选固定标签 临时专线' });
    expect(chip).toHaveTextContent('0');
    await waitFor(() => expect(localStorage.getItem(DESKTOP_SETTINGS_KEY)).toContain('临时专线'));

    // 重新挂载加载后 0 连接固定标签不被清理，也可通过 + 面板选择已有未固定标签
    firstRender.unmount();
    render(<App />);
    expect(await screen.findByRole('button', { name: '筛选固定标签 临时专线' })).toBeVisible();
    await user.click(screen.getByRole('button', { name: '新增常用标签' }));
    await user.click(await screen.findByRole('button', { name: '新增固定标签 办公' }));
    expect(await screen.findByRole('button', { name: '筛选固定标签 办公' })).toBeVisible();
  });

  it('supports multi-select with select-all, batch open, batch tag update and batch delete', async () => {
    const a: Connection = { ...connection, id: 'c-a', name: '机器A', tags: ['办公'] };
    const b: Connection = { ...connection, id: 'c-b', name: '机器B', tags: [] };
    const c: Connection = { ...connection, id: 'c-c', name: '机器C', tags: [] };
    let listData = [a, b, c];
    vi.spyOn(desktopApi, 'list').mockImplementation(async () => listData.map((item) => ({ ...item })));
    const remove = vi.spyOn(desktopApi, 'remove').mockImplementation(async (id) => {
      listData = listData.filter((item) => item.id !== id);
    });
    const update = vi.spyOn(desktopApi, 'update').mockImplementation(async (id, input) => {
      listData = listData.map((item) => (item.id === id ? { ...item, tags: [...input.tags] } : item));
      return listData.find((item) => item.id === id)!;
    });
    openInExistingSessionHostMock.mockResolvedValue(true);
    const user = userEvent.setup();
    render(<App />);

    const checkA = await screen.findByRole('checkbox', { name: '选择连接 机器A' });
    const checkB = screen.getByRole('checkbox', { name: '选择连接 机器B' });
    await user.click(checkA);
    await user.click(checkB);
    expect(await screen.findByLabelText('批量操作栏')).toHaveTextContent('已选 2 项');

    // 表头全选当前页 3 台
    await user.click(screen.getByRole('checkbox', { name: '全选当前页连接' }));
    expect(screen.getByLabelText('批量操作栏')).toHaveTextContent('已选 3 项');

    // 批量打开：走共享会话窗口复用，不为每个连接新建独立 OS 窗口
    await user.click(screen.getByRole('button', { name: '批量连接' }));
    await waitFor(() => expect(openInExistingSessionHostMock).toHaveBeenCalledTimes(3));
    expect(screen.queryByLabelText('批量操作栏')).toBeNull();

    // 重新勾选前两台，批量添加标签
    await user.click(checkA);
    await user.click(checkB);
    await user.click(screen.getByRole('button', { name: '批量添加标签' }));
    await user.type(await screen.findByRole('textbox', { name: '批量添加的标签名' }), '批量组{Enter}');
    await waitFor(() => expect(listData[0].tags).toContain('批量组'));
    expect(listData[1].tags).toContain('批量组');
    expect(listData[2].tags).not.toContain('批量组');
    await waitFor(() => expect(update).toHaveBeenCalledTimes(2));

    // 批量删除：确认弹窗后调用 2 次 remove 并从列表移除
    await user.click(screen.getByRole('button', { name: '批量删除连接' }));
    const alert = await screen.findByRole('alertdialog');
    expect(alert).toHaveTextContent('批量删除 2 个连接？');
    await user.click(screen.getByRole('button', { name: '删除' }));
    await waitFor(() => expect(remove).toHaveBeenCalledTimes(2));
    expect(remove.mock.calls.map((call) => call[0]).sort()).toEqual(['c-a', 'c-b']);
    await waitFor(() => expect(screen.queryByRole('button', { name: '打开 机器A' })).toBeNull());
    expect(screen.getByRole('button', { name: '打开 机器C' })).toBeVisible();
  });
});
