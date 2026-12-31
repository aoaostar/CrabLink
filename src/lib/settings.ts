export type CloseWindowAction = 'ask' | 'tray' | 'exit';

export interface DesktopSettings {
  /** 点击连接/双击行时直接在独立 RDP 窗口打开，不附加到主窗口标签。 */
  defaultOpenDetached: boolean;
  /** 重启应用后恢复上次选中的标签筛选条件。 */
  rememberTagFilter: boolean;
  /** 当前选中的筛选标签（固定标签点击为单选，下拉筛选器支持多选，多选为任一匹配）。 */
  selectedTags: string[];
  /** 固定在顶部快捷筛选栏的标签。 */
  pinnedTags: string[];
  /** 关闭主窗口时的默认行为：每次询问 / 最小化到托盘 / 直接退出。 */
  closeAction: CloseWindowAction;
  /** 意外断线后是否自动重连。 */
  autoReconnect: boolean;
  /** 自动重连的最大尝试次数。 */
  reconnectAttempts: number;
  /** 每次自动重连之间的间隔（秒）。 */
  reconnectIntervalSeconds: number;
}

export const DESKTOP_SETTINGS_KEY = 'crablink-desktop:settings';

export const DEFAULT_DESKTOP_SETTINGS: DesktopSettings = {
  defaultOpenDetached: true,
  rememberTagFilter: true,
  selectedTags: [],
  pinnedTags: [],
  closeAction: 'ask',
  autoReconnect: true,
  reconnectAttempts: 3,
  reconnectIntervalSeconds: 5,
};

const RECONNECT_ATTEMPT_OPTIONS = [1, 3, 5, 10];
const RECONNECT_INTERVAL_OPTIONS = [3, 5, 10, 15];

export function sanitizeTagList(value: unknown, maxCount = 50): string[] {
  if (!Array.isArray(value)) return [];
  const result: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const tag = item.trim();
    if (!tag || Array.from(tag).length > 32 || result.includes(tag)) continue;
    result.push(tag);
    if (result.length >= maxCount) break;
  }
  return result;
}

export function loadDesktopSettings(): DesktopSettings {
  try {
    const raw = localStorage.getItem(DESKTOP_SETTINGS_KEY);
    if (!raw) return { ...DEFAULT_DESKTOP_SETTINGS };
    const parsed = JSON.parse(raw) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== 'object') return { ...DEFAULT_DESKTOP_SETTINGS };
    return {
      defaultOpenDetached: parsed.defaultOpenDetached !== false,
      rememberTagFilter: parsed.rememberTagFilter !== false,
      selectedTags: sanitizeTagList(parsed.selectedTags),
      pinnedTags: sanitizeTagList(parsed.pinnedTags, 50),
      closeAction: sanitizeCloseAction(parsed.closeAction),
      autoReconnect: parsed.autoReconnect !== false,
      reconnectAttempts: sanitizeNumericOption(parsed.reconnectAttempts, RECONNECT_ATTEMPT_OPTIONS, 3),
      reconnectIntervalSeconds: sanitizeNumericOption(parsed.reconnectIntervalSeconds, RECONNECT_INTERVAL_OPTIONS, 5),
    };
  } catch {
    return { ...DEFAULT_DESKTOP_SETTINGS };
  }
}

export function sanitizeCloseAction(value: unknown): CloseWindowAction {
  return value === 'tray' || value === 'exit' ? value : 'ask';
}

function sanitizeNumericOption(value: unknown, options: number[], fallback: number): number {
  return typeof value === 'number' && options.includes(value) ? value : fallback;
}

export function saveDesktopSettings(settings: DesktopSettings): void {
  try {
    localStorage.setItem(DESKTOP_SETTINGS_KEY, JSON.stringify(settings));
  } catch {
    // localStorage 不可用时仅保留内存态，不阻断主流程。
  }
}

export function validateConnectionName(name: string): string | null {
  const trimmed = name.trim();
  if (!trimmed) return '请输入连接名称';
  if (Array.from(trimmed).length > 128) return '连接名称不能超过 128 个字符';
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return '连接名称不能包含控制字符';
  return null;
}

/** 把逗号分隔或回车提交的草稿合并进现有标签，返回新列表或错误信息。 */
export function mergeTagDraft(currentTags: string[], draft: string): { tags: string[]; error?: string } {
  const parts = draft.split(/[,，]/).map((part) => part.trim()).filter(Boolean);
  const merged = [...currentTags];
  for (const part of parts) {
    if (Array.from(part).length > 32) return { tags: currentTags, error: '每个标签不能超过 32 个字符' };
    if (!merged.includes(part)) merged.push(part);
  }
  if (merged.length > 20) return { tags: currentTags, error: '最多允许 20 个标签' };
  return { tags: merged };
}

/** 标签筛选：未选择时全部通过；多选时为任一匹配（OR），固定标签点击只产生单选。 */
export function matchesSelectedTags(itemTags: string[], selectedTags: string[]): boolean {
  return selectedTags.length === 0 || selectedTags.some((tag) => itemTags.includes(tag));
}
