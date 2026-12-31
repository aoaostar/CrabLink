import { invoke } from '@tauri-apps/api/core';

export type Protocol = 'rdp';
export interface Connection {
  id: string;
  name: string;
  protocol: Protocol;
  host: string;
  port: number;
  username: string;
  tags: string[];
  description: string;
  has_password: boolean;
  server_key_fingerprint: string | null;
  width: number;
  height: number;
  scale_factor: number;
  dynamic_resolution: boolean;
  clipboard: boolean;
  last_used_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface ConnectionInput {
  name: string;
  protocol: Protocol;
  host: string;
  port: number;
  username: string;
  tags: string[];
  description: string;
  password?: string;
  clearPassword?: boolean;
  width: number;
  height: number;
  scaleFactor: number;
  dynamicResolution: boolean;
  clipboard: boolean;
}

export interface LocalSession {
  id: string;
  url: string;
  sessionId?: string;
}

export interface DetachWindowOptions {
  sessionId?: string;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  tearoff?: boolean;
  /** Creates/reuses the shared independent session window that hosts all connections as tabs. */
  sessionHost?: boolean;
}

const visualPreview = import.meta.env.DEV
  && new URLSearchParams(window.location.search).has('preview')
  && !('__TAURI_INTERNALS__' in window);

const previewConnections: Connection[] = [
  {
    id: 'preview-1', name: '财务生产机', protocol: 'rdp', host: '10.20.0.15', port: 3389,
    username: 'CORP\\administrator', tags: ['生产环境', '财务', 'Windows'], description: '财务部门 Windows 主机，仅允许通过办公网络访问。',
    has_password: true, server_key_fingerprint: 'SHA256:preview',
    width: 1920, height: 1080, scale_factor: 100, dynamic_resolution: true, clipboard: true,
    last_used_at: '2026-12-29T08:30:00Z', created_at: '2026-12-01T08:30:00Z', updated_at: '2026-12-29T08:30:00Z',
  },
  {
    id: 'preview-2', name: '设计工作站', protocol: 'rdp', host: 'design-ws02.local', port: 3389,
    username: 'designer', tags: ['设计团队', '工作站'], description: '高分辨率设计工作站，启用动态 DPI 与文本剪贴板。',
    has_password: true, server_key_fingerprint: null,
    width: 2560, height: 1440, scale_factor: 150, dynamic_resolution: true, clipboard: true,
    last_used_at: '2026-12-28T10:00:00Z', created_at: '2026-12-02T08:30:00Z', updated_at: '2026-12-28T10:00:00Z',
  },
  {
    id: 'preview-3', name: 'Windows 11 测试机', protocol: 'rdp', host: '192.168.50.86', port: 3389,
    username: 'LAB\\tester', tags: ['测试环境', 'Win11', '回归'], description: '',
    has_password: false, server_key_fingerprint: null,
    width: 1280, height: 720, scale_factor: 100, dynamic_resolution: true, clipboard: true,
    last_used_at: null, created_at: '2026-12-20T08:30:00Z', updated_at: '2026-12-20T08:30:00Z',
  },
  {
    id: 'preview-4', name: '构建代理 01', protocol: 'rdp', host: 'build-agent-01.local', port: 3390,
    username: 'builder', tags: ['生产环境', 'CI', '构建'], description: '日常构建与发布代理，非标准 RDP 端口。',
    has_password: true, server_key_fingerprint: 'SHA256:preview',
    width: 1920, height: 1080, scale_factor: 100, dynamic_resolution: false, clipboard: false,
    last_used_at: '2026-12-27T09:00:00Z', created_at: '2026-12-10T08:30:00Z', updated_at: '2026-12-27T09:00:00Z',
  },
];

export interface OneRemotePreviewItem {
  sourceId: string;
  name: string;
  host: string;
  port: number;
  username: string;
  tags: string[];
  hasPassword: boolean;
  nameConflict: boolean;
  passwordWarning: string | null;
  invalidReason: string | null;
}

export interface OneRemotePreview {
  path: string;
  defaultPath: string;
  items: OneRemotePreviewItem[];
  ignoredNonRdp: number;
}

export interface OneRemoteImportFailure {
  sourceId: string;
  name: string;
  reason: string;
}

export interface OneRemoteImportResult {
  imported: number;
  failed: OneRemoteImportFailure[];
  passwordFailed: string[];
  ignoredNonRdp: number;
  created: Connection[];
}

export interface ConnectivityResult {
  reachable: boolean;
  latencyMs: number | null;
  error: string | null;
}

export interface BackupImportResult {
  imported: number;
  skipped: string[];
  failed: Array<{ name: string; reason: string }>;
}

export const desktopApi = {
  healthCheck: () => invoke<string>('health_check'),
  testConnectivity: (host: string, port: number) => visualPreview
    ? Promise.resolve<ConnectivityResult>({ reachable: true, latencyMs: 12.3, error: null })
    : invoke<ConnectivityResult>('test_connection_connectivity', { host, port }),
  exportBackup: () => invoke<string | null>('export_connections_backup'),
  importBackup: () => invoke<BackupImportResult | null>('import_connections_backup'),
  list: () => visualPreview ? Promise.resolve(previewConnections.map((item) => ({ ...item }))) : invoke<Connection[]>('list_connections'),
  get: (id: string) => visualPreview
    ? Promise.resolve(previewConnections.find((item) => item.id === id)).then((item) => { if (!item) throw new Error('预览连接不存在'); return { ...item }; })
    : invoke<Connection>('get_connection', { id }),
  create: (input: ConnectionInput) => invoke<Connection>('create_connection', { input }),
  update: (id: string, input: ConnectionInput) => {
    if (!visualPreview) return invoke<Connection>('update_connection', { id, input });
    const index = previewConnections.findIndex((item) => item.id === id);
    if (index < 0) return Promise.reject(new Error('预览连接不存在'));
    const current = previewConnections[index];
    const next: Connection = {
      ...current,
      name: input.name,
      host: input.host,
      port: input.port,
      username: input.username,
      tags: [...input.tags],
      description: input.description,
      width: input.width,
      height: input.height,
      scale_factor: input.scaleFactor,
      dynamic_resolution: input.dynamicResolution,
      clipboard: input.clipboard,
      has_password: input.clearPassword ? false : Boolean(input.password) || current.has_password,
      updated_at: new Date().toISOString(),
    };
    previewConnections[index] = next;
    return Promise.resolve({ ...next, tags: [...next.tags] });
  },
  getPassword: (id: string) => visualPreview
    ? Promise.resolve(previewConnections.find((item) => item.id === id)?.has_password ? 'Preview@2026' : null)
    : invoke<string | null>('get_connection_password', { id }),
  remove: (id: string) => invoke<void>('delete_connection', { id }),
  prepareRdp: (id: string) => invoke<LocalSession>('prepare_rdp_session', { id }),
  attachRdp: (sessionId: string) => invoke<LocalSession>('attach_rdp_session', { sessionId }),
  detachRdp: (id: string, options?: DetachWindowOptions) => visualPreview
    ? Promise.resolve('preview-rdp-window')
    : options
    ? invoke<string>('detach_rdp_session', {
        id,
        sessionId: options.sessionId ?? null,
        x: options.x ?? null,
        y: options.y ?? null,
        width: options.width ?? null,
        height: options.height ?? null,
        tearoff: options.tearoff ?? null,
        sessionHost: options.sessionHost ?? null,
      })
    : invoke<string>('detach_rdp_session', { id }),
  stopRdp: (id: string) => invoke<void>('stop_rdp_session', { id }),
  pickOneRemoteDb: () => visualPreview
    ? Promise.resolve('C:\\1Remote\\1Remote.db')
    : invoke<string | null>('pick_1remote_db'),
  previewOneRemote: (path?: string) => visualPreview
    ? Promise.resolve<OneRemotePreview>({
        path: path?.trim() || 'C:\\Users\\Pluto\\AppData\\Roaming\\1Remote\\1Remote.db',
        defaultPath: 'C:\\Users\\Pluto\\AppData\\Roaming\\1Remote\\1Remote.db',
        ignoredNonRdp: 0,
        items: [
          { sourceId: 'mock-1', name: '示例财务机', host: '10.0.0.10', port: 3389, username: 'admin', tags: ['生产'], hasPassword: true, nameConflict: true, passwordWarning: null, invalidReason: null },
          { sourceId: 'mock-2', name: '示例测试机', host: '10.0.0.11', port: 3389, username: 'tester', tags: ['测试'], hasPassword: true, nameConflict: false, passwordWarning: null, invalidReason: null },
        ],
      })
    : invoke<OneRemotePreview>('preview_1remote', { path: path?.trim() ? path.trim() : null }),
  importOneRemote: (path: string, selectedIds: string[]) => visualPreview
    ? Promise.resolve<OneRemoteImportResult>({ imported: selectedIds.length, failed: [], passwordFailed: [], ignoredNonRdp: 0, created: [] })
    : invoke<OneRemoteImportResult>('import_1remote', { path, selectedIds }),
  getAppVersion: () => invoke<string>('get_app_version'),
  getUpdateConfig: () => invoke<UpdateAutoCheckConfig>('get_update_config'),
  setUpdateConfig: (config: UpdateAutoCheckConfig) => invoke<UpdateAutoCheckConfig>('set_update_config', { config }),
  checkForUpdate: () => invoke<UpdateInfo | null>('check_for_update_command'),
  installUpdate: () => invoke<void>('install_update'),
  hideMainWindowToTray: () => invoke<void>('hide_main_window_to_tray'),
  quitApp: () => invoke<void>('quit_app'),
  getQuickSearchShortcut: (): Promise<string | null> => {
    if (!('__TAURI_INTERNALS__' in window)) return Promise.resolve(null);
    return invoke<string | null>('get_quick_search_shortcut');
  },
  setQuickSearchShortcut: (shortcut: string | null): Promise<string | null> => {
    if (!('__TAURI_INTERNALS__' in window)) return Promise.resolve(shortcut?.trim() || null);
    return invoke<string | null>('set_quick_search_shortcut', { shortcut: shortcut?.trim() || null });
  },
  openQuickSearchWindow: () => invoke<void>('open_quick_search_window'),
  notifyQuickSearchShown: () => invoke<void>('notify_quick_search_shown'),
  openConnectionInMainWindow: (id: string) => invoke<void>('open_connection_in_main_window', { id }),
};

export interface UpdateAutoCheckConfig {
  enabled: boolean;
  intervalHours: number;
}

export const DEFAULT_UPDATE_AUTO_CHECK_CONFIG: UpdateAutoCheckConfig = { enabled: true, intervalHours: 4 };

export interface UpdateInfo {
  currentVersion: string;
  version: string;
  body?: string | null;
  date?: string | null;
}

export interface UpdateProgress {
  downloaded: number;
  contentLength?: number | null;
  finished: boolean;
}

/** 构造局部更新用的完整 ConnectionInput；不传 password/clearPassword 时后端保留原密码。 */
export function toConnectionInput(
  connection: Connection,
  overrides: { name?: string; tags?: string[] } = {},
): ConnectionInput {
  return {
    name: overrides.name ?? connection.name,
    protocol: 'rdp',
    host: connection.host,
    port: connection.port,
    username: connection.username,
    tags: overrides.tags ?? connection.tags,
    description: connection.description,
    width: connection.width,
    height: connection.height,
    scaleFactor: connection.scale_factor,
    dynamicResolution: connection.dynamic_resolution,
    clipboard: connection.clipboard,
  };
}

export function errorMessage(error: unknown) {
  if (typeof error === 'string') return error;
  if (error && typeof error === 'object' && 'message' in error && typeof error.message === 'string') return error.message;
  return '操作失败，请稍后重试';
}
