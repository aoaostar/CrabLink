import { ChevronDownIcon, DownloadIcon, InfoIcon, MonitorIcon, MoonIcon, PlusIcon, RefreshCwIcon, SearchIcon, SettingsIcon, SunIcon, TagsIcon, XIcon, ZapIcon } from 'lucide-react';
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from '@/components/ui/empty';
import { Input } from '@/components/ui/input';
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from '@/components/ui/input-group';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Spinner } from '@/components/ui/spinner';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { listenSafe } from '@/lib/appEvents';
import { notify } from '@/lib/notify';
import { toggleThemeWithTransition } from '@/lib/themeTransition';
import { applyThemeClass, loadThemeMode, persistThemeMode, resolveDark, useSystemDark, type ThemeMode } from '@/lib/theme';
import { loadDesktopSettings, matchesSelectedTags, saveDesktopSettings, type DesktopSettings } from '@/lib/settings';
import { addTagToList, mapWithConcurrency, removeTagFromList, renameInPinnedList, renameTagInList, validateSingleTag } from '@/lib/tagBatch';
import { desktopApi, errorMessage, toConnectionInput, type Connection, type UpdateInfo, type UpdateProgress } from './api';
import { AdoptHandoffCoordinator } from './adoptHandoff';
import { acquireDragChipWindow, focusCurrentNativeWindow, notifyReattachCompleted, onReattachCompleted, onReattachRequested, onTabDropHoverChange, openInExistingSessionHost, releaseDragPreviewWindow, sendTabToWindow } from './nativeDocking';
import { useTabPointerDrag, type PointerTabItem, type TabDropOutcome } from './tabDrag';
import AboutDialog from './components/AboutDialog';
import ConnectionEditor from './components/ConnectionEditor';
import ConnectionTable from './components/ConnectionTable';
import ImportDataDialog from './components/ImportDataDialog';
import SessionTabBar from './components/SessionTabBar';
import SettingsDialog from './components/SettingsDialog';
import TagFilterBar from './components/TagFilterBar';
import UpdateDialog, { type UpdatePhase } from './components/UpdateDialog';
import WindowFrame from './components/WindowFrame';

const RdpSession = lazy(() => import('./components/RdpSession'));
const DetachedSessionWindow = lazy(() => import('./components/DetachedSessionWindow'));
const DragChipWindow = lazy(() => import('./components/DragChipWindow'));
const QuickSearchWindow = lazy(() => import('./components/QuickSearchWindow'));

interface SessionTab { key: string; connection: Connection; autoStart?: boolean; sessionId?: string; connected?: boolean; reconnectNonce?: number }

export default function App() {
  const params = useMemo(() => new URLSearchParams(window.location.search), []);
  const detachedId = params.get('detached');
  const initialSessionId = params.get('sessionId') ?? undefined;
  const tearoff = params.get('tearoff') === '1';
  const chipPool = params.get('chipPool') === '1';
  const quickSearch = params.get('quickSearch') === '1';
  if (quickSearch) {
    return (
      <Suspense fallback={<div className="size-full bg-background" />}>
        <QuickSearchWindow />
      </Suspense>
    );
  }
  if (chipPool) {
    return (
      <Suspense fallback={<div className="size-full bg-background" />}>
        <DragChipWindow />
      </Suspense>
    );
  }
  return detachedId
    ? (
      <Suspense fallback={<div className="grid min-h-64 place-items-center"><Spinner className="size-6" /></div>}>
        <DetachedSessionWindow id={detachedId} initialSessionId={initialSessionId} tearoff={tearoff} />
      </Suspense>
    )
    : <ConnectionManager />;
}

function ConnectionManager() {
  const [connections, setConnections] = useState<Connection[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [search, setSearch] = useState('');
  const [settings, setSettings] = useState<DesktopSettings>(() => {
    const loaded = loadDesktopSettings();
    return loaded.rememberTagFilter ? loaded : { ...loaded, selectedTags: [] };
  });
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [importDataOpen, setImportDataOpen] = useState(false);
  const [aboutOpen, setAboutOpen] = useState(false);
  const [updateOpen, setUpdateOpen] = useState(false);
  const [updatePhase, setUpdatePhase] = useState<UpdatePhase>('idle');
  const [updateInfo, setUpdateInfo] = useState<UpdateInfo | null>(null);
  const [updateError, setUpdateError] = useState('');
  const [updateProgress, setUpdateProgress] = useState<{ downloaded: number; contentLength: number | null } | null>(null);
  const [currentVersion, setCurrentVersion] = useState('0.1.0');
  const [closeDialogOpen, setCloseDialogOpen] = useState(false);
  const [closeRemember, setCloseRemember] = useState(false);
  const [closeBusy, setCloseBusy] = useState(false);
  const [editor, setEditor] = useState<Connection | 'new' | null>(null);
  const [duplicate, setDuplicate] = useState(false);
  const [deleteTargets, setDeleteTargets] = useState<Connection[]>([]);
  const [deleting, setDeleting] = useState(false);
  const [tagRenameSource, setTagRenameSource] = useState<string | null>(null);
  const [tagRenameDraft, setTagRenameDraft] = useState('');
  const [tagRenameError, setTagRenameError] = useState('');
  const [tagDeleteTarget, setTagDeleteTarget] = useState<string | null>(null);
  const [tagBusy, setTagBusy] = useState(false);
  const [sessions, setSessions] = useState<SessionTab[]>([]);
  const [activeSession, setActiveSession] = useState('');
  const [view, setView] = useState<'connections' | 'sessions'>('connections');
  const [themeMode, setThemeMode] = useState<ThemeMode>(loadThemeMode);
  const systemDark = useSystemDark();
  const dark = resolveDark(themeMode, systemDark);
  const [backendHealthy, setBackendHealthy] = useState<boolean | null>(null);
  const [dropHover, setDropHover] = useState(false);
  const connectionsRef = useRef(connections);
  const sessionsRef = useRef(sessions);
  const activeSessionRef = useRef(activeSession);
  const adoptHandoffRef = useRef<AdoptHandoffCoordinator | null>(null);
  const sessionHostQueueRef = useRef<Promise<void>>(Promise.resolve());
  const inlineQueuesRef = useRef(new Map<string, Promise<boolean>>());
  const stripRef = useRef<HTMLDivElement>(null);
  connectionsRef.current = connections;
  sessionsRef.current = sessions;
  activeSessionRef.current = activeSession;

  const commitConnections = useCallback((next: Connection[]) => {
    connectionsRef.current = next;
    setConnections(next);
  }, []);

  const commitSessions = useCallback((next: SessionTab[]) => {
    sessionsRef.current = next;
    setSessions(next);
  }, []);

  const load = useCallback(async () => {
    setLoadError('');
    try {
      const items = await desktopApi.list();
      commitConnections(items);
      const validTags = new Set(items.flatMap((item) => item.tags));
      setSettings((current) => {
        const pinnedSet = new Set(current.pinnedTags);
        // 固定标签允许保留暂无连接使用的标签（如「+」新建的 0 连接标签），不在此处裁剪。
        const selectedTags = current.selectedTags.filter((item) => validTags.has(item) || pinnedSet.has(item));
        if (selectedTags.length === current.selectedTags.length) return current;
        return { ...current, selectedTags };
      });
    }
    catch (error) { setLoadError(errorMessage(error)); }
    finally { setLoading(false); }
  }, [commitConnections]);

  const openSessionTab = useCallback((connection: Connection, autoStart = false, sessionId?: string): string => {
    const key = `${connection.id}-${crypto.randomUUID()}`;
    const tab: SessionTab = { key, connection, autoStart, ...(sessionId ? { sessionId } : {}) };
    commitSessions([...sessionsRef.current, tab]);
    setActiveSession(key);
    setView('sessions');
    return key;
  }, [commitSessions]);

  const openSession = useCallback((connection: Connection, autoStart = false) => {
    openSessionTab(connection, autoStart);
  }, [openSessionTab]);

  useEffect(() => { void load(); }, [load]);
  // Pre-warm one hidden lightweight drag preview chip so tearing off a tab shows it immediately.
  useEffect(() => {
    const timer = window.setTimeout(() => {
      void acquireDragChipWindow('', 0, 0, false).catch(() => undefined);
    }, 800);
    return () => window.clearTimeout(timer);
  }, []);
  useEffect(() => {
    const coordinator = new AdoptHandoffCoordinator();
    coordinator.start();
    adoptHandoffRef.current = coordinator;
    return () => {
      adoptHandoffRef.current = null;
      coordinator.dispose();
    };
  }, []);
  useEffect(() => {
    applyThemeClass(dark);
    persistThemeMode(themeMode);
  }, [dark, themeMode]);
  // 后端健康检查：轻量 invoke 轮询，失败仅影响状态栏展示，不打扰用户。
  useEffect(() => {
    let disposed = false;
    const probe = () => {
      desktopApi.healthCheck()
        .then((value) => { if (!disposed) setBackendHealthy(value === 'ok'); })
        .catch(() => { if (!disposed) setBackendHealthy(false); });
    };
    probe();
    const timer = window.setInterval(probe, 30000);
    return () => { disposed = true; window.clearInterval(timer); };
  }, []);
  useEffect(() => { saveDesktopSettings(settings); }, [settings]);
  useEffect(() => {
    const listener = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey) return;
      const key = event.key.toLowerCase();
      if (key === 'k' && view === 'connections' && !editor && !settingsOpen && !importDataOpen) {
        event.preventDefault();
        document.getElementById('desktop-search')?.focus();
      } else if (event.key === ',' && view === 'connections' && !editor) {
        event.preventDefault();
        setSettingsOpen((open) => !open);
      } else if (key === 't' && !editor && !settingsOpen && !importDataOpen) {
        // Ctrl+T：新建连接配置。
        event.preventDefault();
        setDuplicate(false);
        setEditor('new');
      } else if (key === 'w' && !editor && !settingsOpen && sessionsRef.current.length > 0) {
        // Ctrl+W：仅关闭当前会话标签，不用于退出程序。
        event.preventDefault();
        if (view === 'sessions' && activeSessionRef.current) closeSessionRef.current?.(activeSessionRef.current, true);
      } else if (event.key === 'Tab' && !editor && !settingsOpen && !importDataOpen && sessionsRef.current.length > 1) {
        event.preventDefault();
        const tabs = sessionsRef.current;
        const index = tabs.findIndex((item) => item.key === activeSessionRef.current);
        const direction = event.shiftKey ? -1 : 1;
        const next = tabs[(index + direction + tabs.length) % tabs.length] ?? tabs[0];
        setActiveSession(next.key);
        setView('sessions');
      }
    };
    window.addEventListener('keydown', listener);
    return () => window.removeEventListener('keydown', listener);
  }, [view, editor, settingsOpen, importDataOpen]);

  useEffect(() => {
    let disposed = false;
    let unlistenReattach: (() => void) | undefined;
    let unlistenHover: (() => void) | undefined;
    let unlistenMerged: (() => void) | undefined;

    void onTabDropHoverChange((active) => { if (!disposed) setDropHover(active); }).then((cleanup) => { if (disposed) cleanup(); else unlistenHover = cleanup; });
    void onReattachRequested(({ connectionId, sourceLabel, sourceTabKey, sessionId }) => {
      void (async () => {
        try {
          const connection = await desktopApi.get(connectionId);
          if (disposed) return;
          openSessionTab(connection, connection.has_password || Boolean(sessionId), sessionId);
          await focusCurrentNativeWindow();
          await notifyReattachCompleted(sourceLabel, sourceTabKey);
        } catch (error) {
          notify.error(errorMessage(error));
        }
      })();
    }).then((cleanup) => { if (disposed) cleanup(); else unlistenReattach = cleanup; });

    // Tabs merged out of main into another window are removed locally without stopping RDP.
    void onReattachCompleted((payload) => {
      if (disposed || !payload.tabKey) return;
      closeSessionRef.current?.(payload.tabKey, false);
    }).then((cleanup) => { if (disposed) cleanup(); else unlistenMerged = cleanup; });

    return () => { disposed = true; unlistenReattach?.(); unlistenHover?.(); unlistenMerged?.(); };
  }, [openSessionTab]);

  const closeSession = useCallback((key: string, stop = true) => {
    const current = sessionsRef.current;
    const index = current.findIndex((item) => item.key === key);
    if (index < 0) return;
    const target = current[index];
    const remaining = current.filter((item) => item.key !== key);
    if (stop && target.sessionId) void desktopApi.stopRdp(target.sessionId).catch(() => undefined);
    commitSessions(remaining);
    if (!remaining.length) {
      setActiveSession('');
      setView('connections');
      return;
    }
    if (!remaining.some((item) => item.key === activeSessionRef.current)) {
      setActiveSession(remaining[Math.min(index, remaining.length - 1)].key);
    }
  }, [commitSessions]);
  const closeSessionRef = useRef(closeSession);
  closeSessionRef.current = closeSession;

  const tagSummary = useMemo(() => {
    const counts = new Map<string, number>();
    for (const item of connections) {
      for (const tagName of new Set(item.tags.filter(Boolean))) counts.set(tagName, (counts.get(tagName) ?? 0) + 1);
    }
    return [...counts.entries()]
      .sort(([a], [b]) => a.localeCompare(b, 'zh-CN'))
      .map(([name, count]) => ({ name, count }));
  }, [connections]);

  const availableTags = useMemo(() => tagSummary.map((item) => item.name), [tagSummary]);

  const tagItems = useMemo(() => {
    const options: { label: string; value: string }[] = [{ label: '全部标签', value: 'all' }];
    const names = new Set([...availableTags, ...settings.selectedTags]);
    for (const name of [...names].sort((a, b) => a.localeCompare(b, 'zh-CN'))) options.push({ label: name, value: name });
    return options;
  }, [availableTags, settings.selectedTags]);

  // 下拉筛选器多选：任一标签命中即显示（OR）；固定标签点击仍为单选替换。
  const toggleDropdownTag = useCallback((tagName: string) => {
    setSettings((current) => ({
      ...current,
      selectedTags: current.selectedTags.includes(tagName)
        ? current.selectedTags.filter((item) => item !== tagName)
        : [...current.selectedTags, tagName],
    }));
  }, []);

  const filtered = useMemo(() => connections.filter((item) => {
    const query = search.toLowerCase().trim();
    const matchesSearch = !query || [item.name, item.host, `${item.host}:${item.port}`, String(item.port), item.username, item.description, ...item.tags]
      .some((value) => value.toLowerCase().includes(query));
    const matchesTag = matchesSelectedTags(item.tags, settings.selectedTags);
    return matchesSearch && matchesTag;
  }), [connections, search, settings.selectedTags]);

  const updateSettings = useCallback((patch: Partial<DesktopSettings>) => {
    setSettings((current) => ({ ...current, ...patch }));
  }, []);

  // 固定标签单选筛选：点击新标签替换当前筛选，再次点击已选标签取消筛选。
  const toggleTagFilter = useCallback((tagName: string) => {
    setSettings((current) => ({
      ...current,
      selectedTags: current.selectedTags.length === 1 && current.selectedTags[0] === tagName ? [] : [tagName],
    }));
  }, []);

  const setSelectedTagList = useCallback((selectedTags: string[]) => {
    setSettings((current) => ({ ...current, selectedTags }));
  }, []);

  const togglePinTag = useCallback((tagName: string) => {
    setSettings((current) => ({
      ...current,
      pinnedTags: current.pinnedTags.includes(tagName)
        ? current.pinnedTags.filter((item) => item !== tagName)
        : [...current.pinnedTags, tagName],
    }));
  }, []);

  const addPinnedTag = useCallback((tagName: string) => {
    const trimmed = tagName.trim();
    if (!trimmed) return;
    setSettings((current) => current.pinnedTags.includes(trimmed)
      ? current
      : { ...current, pinnedTags: [...current.pinnedTags, trimmed] });
  }, []);

  const reorderPinnedTags = useCallback((sourceTag: string, targetTag: string) => {
    if (sourceTag === targetTag) return;
    setSettings((current) => {
      const from = current.pinnedTags.indexOf(sourceTag);
      const to = current.pinnedTags.indexOf(targetTag);
      if (from < 0 || to < 0) return current;
      const next = [...current.pinnedTags];
      next.splice(from, 1);
      next.splice(to, 0, sourceTag);
      return { ...current, pinnedTags: next };
    });
  }, []);

  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const updateOpenRef = useRef(updateOpen);
  updateOpenRef.current = updateOpen;
  const checkingUpdateRef = useRef(false);
  const installingUpdateRef = useRef(false);
  const closeBusyRef = useRef(false);

  const runUpdateCheck = useCallback(async () => {
    if (checkingUpdateRef.current || installingUpdateRef.current) return;
    checkingUpdateRef.current = true;
    setUpdateOpen(true);
    setUpdatePhase('checking');
    setUpdateError('');
    setUpdateProgress(null);
    try {
      const info = await desktopApi.checkForUpdate();
      setUpdateInfo(info);
      setUpdatePhase(info ? 'available' : 'latest');
    } catch (error) {
      setUpdateError(errorMessage(error));
      setUpdatePhase('error');
    } finally {
      checkingUpdateRef.current = false;
    }
  }, []);

  const runInstallUpdate = useCallback(async () => {
    if (installingUpdateRef.current) return;
    installingUpdateRef.current = true;
    setUpdateOpen(true);
    setUpdatePhase('installing');
    setUpdateError('');
    setUpdateProgress(null);
    try {
      await desktopApi.installUpdate();
    } catch (error) {
      setUpdateError(errorMessage(error));
      setUpdatePhase('error');
    } finally {
      installingUpdateRef.current = false;
    }
  }, []);

  const performCloseAction = useCallback(async (action: 'tray' | 'exit', remember: boolean) => {
    if (closeBusyRef.current) return;
    closeBusyRef.current = true;
    setCloseBusy(true);
    setCloseDialogOpen(false);
    if (remember) updateSettings({ closeAction: action });
    try {
      if (action === 'tray') {
        await desktopApi.hideMainWindowToTray();
        closeBusyRef.current = false;
        setCloseBusy(false);
      } else {
        await desktopApi.quitApp();
      }
    } catch (error) {
      closeBusyRef.current = false;
      setCloseBusy(false);
      notify.error(errorMessage(error));
    }
  }, [updateSettings]);

  const closeRequestHandlerRef = useRef<() => void>(() => undefined);
  const openMainConnectionRef = useRef<(connection: Connection) => void>(() => undefined);
  closeRequestHandlerRef.current = () => {
    if (closeBusyRef.current) return;
    const action = settingsRef.current.closeAction;
    if (action === 'tray') { void performCloseAction('tray', false); return; }
    if (action === 'exit') { void performCloseAction('exit', false); return; }
    setCloseRemember(false);
    setCloseDialogOpen(true);
  };

  useEffect(() => {
    let disposed = false;
    const cleanups: Array<() => void> = [];
    const track = (cleanup: () => void) => { if (disposed) cleanup(); else cleanups.push(cleanup); };

    desktopApi.getAppVersion().then((value) => { if (!disposed && value) setCurrentVersion(value); }).catch(() => undefined);
    void listenSafe<UpdateInfo>('crablink:update-available', (info) => {
      if (!info?.version || installingUpdateRef.current) return;
      setUpdateInfo(info);
      if (!updateOpenRef.current) notify.info(`发现新版本 v${info.version}，可在「设置 → 检查更新」中更新`);
      if (updateOpenRef.current) setUpdatePhase('available');
    }).then(track);
    void listenSafe<UpdateProgress>('crablink:update-progress', (progress) => {
      if (progress) setUpdateProgress({ downloaded: progress.downloaded, contentLength: progress.contentLength ?? null });
    }).then(track);
    void listenSafe<string>('crablink:tray-menu', (action) => {
      if (action === 'check-update') void runUpdateCheck();
      else if (action === 'about') setAboutOpen(true);
    }).then(track);
    void listenSafe<unknown>('crablink:close-requested', () => {
      closeRequestHandlerRef.current();
    }).then(track);
    void listenSafe<string>('crablink:open-main-connection', (connectionId) => {
      if (!connectionId || disposed) return;
      void desktopApi.get(connectionId)
        .then((connection) => { if (!disposed) openMainConnectionRef.current(connection); })
        .catch(() => { if (!disposed) notify.error('该连接已不存在'); });
    }).then(track);

    return () => { disposed = true; cleanups.forEach((cleanup) => cleanup()); };
  }, [runUpdateCheck]);

  const openEditor = (connection?: Connection, copy = false) => {
    setDuplicate(copy);
    setEditor(connection ?? 'new');
  };

  const confirmDelete = async () => {
    if (!deleteTargets.length || deleting) return;
    setDeleting(true);
    try {
      const removedIds = new Set<string>();
      const summary = await mapWithConcurrency(deleteTargets, 4, async (target) => {
        await desktopApi.remove(target.id);
        removedIds.add(target.id);
      });
      const removed = sessionsRef.current.filter((item) => removedIds.has(item.connection.id));
      for (const tab of removed) if (tab.sessionId) void desktopApi.stopRdp(tab.sessionId).catch(() => undefined);
      const remaining = sessionsRef.current.filter((item) => !removedIds.has(item.connection.id));
      commitSessions(remaining);
      if (!remaining.some((item) => item.key === activeSessionRef.current)) setActiveSession(remaining[0]?.key ?? '');
      if (!remaining.length) setView('connections');
      if (summary.failed === 0) notify.success(summary.total > 1 ? `已删除 ${summary.total} 个连接` : '连接已删除');
      else notify.warning(`删除完成：成功 ${summary.succeeded} 个，失败 ${summary.failed} 个`);
      setDeleteTargets([]);
      await load();
    } catch (error) {
      notify.error(errorMessage(error));
    } finally {
      setDeleting(false);
    }
  };

  // Explicit right-click "独立窗口": one separate window dedicated to this connection.
  const openSingleDetachedWindow = useCallback(async (connection: Connection) => {
    try {
      await desktopApi.detachRdp(connection.id);
      if (!connection.has_password) notify.info('已创建独立窗口，请在独立窗口输入 RDP 密码');
    } catch (error) {
      notify.error(errorMessage(error));
    }
  }, []);

  // Default "独立窗口" behavior: ONE shared session window relative to the main window,
  // with every connection opened as a tab inside it (never one OS window per connection).
  // Serialized per click so rapid clicks cannot race into creating duplicate windows or events before boot.
  const openSharedSessionConnection = useCallback((connection: Connection) => {
    const run = sessionHostQueueRef.current.catch(() => undefined).then(async () => {
      try {
        const reused = await openInExistingSessionHost(connection.id);
        if (!reused) await desktopApi.detachRdp(connection.id, { sessionHost: true });
        if (!connection.has_password) notify.info('已在会话窗口打开标签，请输入本次 RDP 密码');
      } catch (error) {
        notify.error(errorMessage(error));
      }
    });
    sessionHostQueueRef.current = run.then(() => undefined, () => undefined);
  }, []);

  const openMainConnection = useCallback((connection: Connection) => {
    openSession(connection, true);
  }, [openSession]);
  openMainConnectionRef.current = openMainConnection;

  const openDefaultConnection = useCallback((connection: Connection) => {
    if (settings.defaultOpenDetached) openSharedSessionConnection(connection);
    else openMainConnection(connection);
  }, [openSharedSessionConnection, openMainConnection, settings.defaultOpenDetached]);

  const applyOptimisticInline = useCallback((id: string, patch: { name?: string; tags?: string[] }) => {
    commitConnections(connectionsRef.current.map((item) => (item.id === id ? { ...item, ...patch } : item)));
    commitSessions(sessionsRef.current.map((session) => (
      session.connection.id === id ? { ...session, connection: { ...session.connection, ...patch } } : session
    )));
  }, [commitConnections, commitSessions]);

  const runInlineUpdate = useCallback(async (id: string, patch: { name?: string; tags?: string[] }): Promise<boolean> => {
    const base = connectionsRef.current.find((item) => item.id === id);
    if (!base) { notify.error('连接不存在或已被删除'); return false; }
    applyOptimisticInline(id, patch);
    try {
      const next = { ...base, ...patch };
      const saved = await desktopApi.update(id, toConnectionInput(next, { name: next.name, tags: next.tags }));
      commitConnections(connectionsRef.current.map((item) => (item.id === id ? saved : item)));
      commitSessions(sessionsRef.current.map((session) => (
        session.connection.id === id ? { ...session, connection: { ...session.connection, ...saved } } : session
      )));
      return true;
    } catch (error) {
      try {
        const fresh = await desktopApi.get(id);
        commitConnections(connectionsRef.current.map((item) => (item.id === id ? fresh : item)));
        commitSessions(sessionsRef.current.map((session) => (
          session.connection.id === id ? { ...session, connection: fresh } : session
        )));
      } catch {
        applyOptimisticInline(id, {
          ...(patch.name !== undefined ? { name: base.name } : {}),
          ...(patch.tags !== undefined ? { tags: base.tags } : {}),
        });
      }
      notify.error(errorMessage(error));
      return false;
    }
  }, [applyOptimisticInline, commitConnections, commitSessions]);

  const saveInlineConnection = useCallback((id: string, patch: { name?: string; tags?: string[] }): Promise<boolean> => {
    const previous = inlineQueuesRef.current.get(id) ?? Promise.resolve(true);
    const next = previous.catch(() => false).then(() => runInlineUpdate(id, patch));
    inlineQueuesRef.current.set(id, next);
    void next.finally(() => {
      if (inlineQueuesRef.current.get(id) === next) inlineQueuesRef.current.delete(id);
    });
    return next;
  }, [runInlineUpdate]);

  const openRenameTagDialog = useCallback((tag: string) => {
    setTagRenameSource(tag);
    setTagRenameDraft(tag);
    setTagRenameError('');
  }, []);

  const confirmRenameTag = async () => {
    const source = tagRenameSource;
    if (!source || tagBusy) return;
    const target = tagRenameDraft.trim();
    const validationError = validateSingleTag(target);
    if (validationError) { setTagRenameError(validationError); return; }
    if (target === source) { setTagRenameSource(null); return; }
    setTagBusy(true);
    setTagRenameError('');
    try {
      const affected = connectionsRef.current.filter((item) => item.tags.includes(source));
      const summary = await mapWithConcurrency(affected, 4, async (item) => {
        const nextTags = renameTagInList(item.tags, source, target);
        await desktopApi.update(item.id, toConnectionInput(item, { tags: nextTags }));
        applyOptimisticInline(item.id, { tags: nextTags });
      });
      setSettings((current) => {
        const pinnedTags = renameInPinnedList(current.pinnedTags, source, target);
        const selectedTags = current.selectedTags.includes(source) ? [target] : current.selectedTags;
        return { ...current, pinnedTags, selectedTags };
      });
      if (summary.failed === 0) notify.success(affected.length ? `已将标签「${source}」重命名为「${target}」（${affected.length} 台连接）` : `标签「${source}」已重命名为「${target}」`);
      else notify.warning(`标签重命名部分完成：成功 ${summary.succeeded} 台，失败 ${summary.failed} 台`);
      setTagRenameSource(null);
      await load();
    } catch (error) {
      notify.error(errorMessage(error));
    } finally {
      setTagBusy(false);
    }
  };

  const confirmDeleteTag = async () => {
    const target = tagDeleteTarget;
    if (!target || tagBusy) return;
    setTagBusy(true);
    try {
      const affected = connectionsRef.current.filter((item) => item.tags.includes(target));
      const summary = await mapWithConcurrency(affected, 4, async (item) => {
        const nextTags = removeTagFromList(item.tags, target);
        await desktopApi.update(item.id, toConnectionInput(item, { tags: nextTags }));
        applyOptimisticInline(item.id, { tags: nextTags });
      });
      setSettings((current) => ({
        ...current,
        pinnedTags: current.pinnedTags.filter((item) => item !== target),
        selectedTags: current.selectedTags.filter((item) => item !== target),
      }));
      if (summary.failed === 0) notify.success(`已删除标签「${target}」（涉及 ${affected.length} 台连接）`);
      else notify.warning(`删除标签部分完成：成功 ${summary.succeeded} 台，失败 ${summary.failed} 台`);
      setTagDeleteTarget(null);
      await load();
    } catch (error) {
      notify.error(errorMessage(error));
    } finally {
      setTagBusy(false);
    }
  };

  const handleBatchOpen = useCallback((items: Connection[]) => {
    if (!items.length) return;
    for (const connection of items) openDefaultConnection(connection);
    notify.success(`已打开 ${items.length} 个连接`);
  }, [openDefaultConnection]);

  const handleBatchUpdateTags = useCallback(async (items: Connection[], mode: 'add' | 'remove', tag: string) => {
    const trimmed = tag.trim();
    if (!items.length || !trimmed) return;
    const summary = await mapWithConcurrency(items, 4, async (item) => {
      const nextTags = mode === 'add' ? addTagToList(item.tags, trimmed) : removeTagFromList(item.tags, trimmed);
      if (nextTags.join('') === item.tags.join('')) return;
      await desktopApi.update(item.id, toConnectionInput(item, { tags: nextTags }));
      applyOptimisticInline(item.id, { tags: nextTags });
    });
    if (summary.failed === 0) {
      notify.success(`已${mode === 'add' ? '为' : '从'} ${items.length} 台连接${mode === 'add' ? '添加' : '移除'}标签「${trimmed}」`);
    } else {
      notify.warning(`批量${mode === 'add' ? '添加' : '移除'}标签完成：成功 ${summary.succeeded} 台，失败 ${summary.failed} 台`);
    }
    await load();
  }, [applyOptimisticInline, load]);

  const reconnectSession = useCallback((key: string) => {
    commitSessions(sessionsRef.current.map((s) => s.key === key ? { ...s, reconnectNonce: (s.reconnectNonce ?? 0) + 1 } : s));
    setActiveSession(key);
    setView('sessions');
  }, [commitSessions]);

  const editSessionConnection = useCallback(async (connectionId: string) => {
    const cached = connectionsRef.current.find((item) => item.id === connectionId);
    try {
      const value = cached ?? await desktopApi.get(connectionId);
      setDuplicate(false);
      setEditor(value);
    } catch (error) {
      notify.error(errorMessage(error));
    }
  }, []);

  const detachOpenSession = useCallback(async (session: SessionTab) => {
    try {
      if (session.sessionId) await desktopApi.detachRdp(session.connection.id, { sessionId: session.sessionId });
      else {
        await desktopApi.detachRdp(session.connection.id);
        if (!session.connection.has_password) notify.info('已创建独立窗口，请在独立窗口输入 RDP 密码');
      }
      closeSession(session.key, false);
    } catch (error) {
      notify.error(errorMessage(error));
    }
  }, [closeSession]);

  const reorderSessions = useCallback((activeKey: string, targetKey: string) => {
    const current = sessionsRef.current;
    const from = current.findIndex((tab) => tab.key === activeKey);
    const to = current.findIndex((tab) => tab.key === targetKey);
    if (from < 0 || to < 0 || from === to) return;
    const next = [...current];
    const [moved] = next.splice(from, 1);
    next.splice(to, 0, moved);
    commitSessions(next);
  }, [commitSessions]);

  const createTearOffWindow = useCallback((item: PointerTabItem, grabPhysical: { x: number; y: number }) => {
    return acquireDragChipWindow(item.label, grabPhysical.x, grabPhysical.y, true);
  }, []);

  const handleDrop = useCallback(async (outcome: TabDropOutcome) => {
    if (!outcome.tornOff) return;
    const sourceTab = sessionsRef.current.find((tab) => tab.key === outcome.item.key);
    const sessionId = sourceTab?.sessionId ?? outcome.item.sessionId;
    if (outcome.cancelled) {
      if (outcome.tempLabel) await releaseDragPreviewWindow(outcome.tempLabel);
      return;
    }
    if (outcome.targetLabel) {
      if (outcome.tempLabel) await releaseDragPreviewWindow(outcome.tempLabel);
      await sendTabToWindow(outcome.targetLabel, outcome.item.connectionId, outcome.item.key, sessionId);
      return;
    }
    if (outcome.tempLabel && sourceTab) {
      const targetWindow = outcome.tempLabel;
      const coordinator = adoptHandoffRef.current;
      if (!coordinator) {
        notify.warning('窗口接管组件尚未就绪，标签已保留在主窗口');
        return;
      }
      coordinator.startSend({
        targetLabel: targetWindow,
        connectionId: sourceTab.connection.id,
        ...(sessionId ? { sessionId } : {}),
        onAck: () => closeSession(sourceTab.key, false),
        onTimeout: () => notify.warning('新窗口未能接管会话，标签已保留在主窗口'),
      });
    } else if (!outcome.tempLabel) {
      notify.error('独立会话窗口未能创建，标签已保留在主窗口');
    }
  }, [closeSession]);

  const { draggingKey, onTabPointerDown } = useTabPointerDrag({
    stripRef,
    moveWindowOnDrag: false,
    createTearOffWindow,
    onReorder: reorderSessions,
    onDrop: handleDrop,
  });

  return (
    <WindowFrame
      title={view === 'sessions' ? '远程会话' : '连接管理'}
      showFullscreenButton={false}
      tab={sessions.length > 0 ? (
        <SessionTabBar
          variant="main"
          tabs={sessions.map((session) => ({
            key: session.key,
            connectionId: session.connection.id,
            ...(session.sessionId ? { sessionId: session.sessionId } : {}),
            label: session.connection.name,
            host: session.connection.host,
            connected: session.connected,
            width: session.connection.width,
            height: session.connection.height,
          }))}
          activeKey={activeSession}
          viewingConnections={view === 'connections'}
          dropHover={dropHover}
          draggingKey={draggingKey}
          stripRef={stripRef}
          onTabPointerDown={onTabPointerDown}
          onSelect={(key) => { setActiveSession(key); setView('sessions'); }}
          onClose={(key) => closeSession(key, true)}
          onReconnect={reconnectSession}
          onEditConnection={(connectionId) => { void editSessionConnection(connectionId); }}
          onDetachTab={(key) => {
            const target = sessionsRef.current.find((s) => s.key === key);
            if (target) void detachOpenSession(target);
          }}
          onOpenConnection={openDefaultConnection}
          onShowConnections={() => setView('connections')}
          onCreateConnection={() => openEditor()}
        />
      ) : undefined}
    >
      <main className="flex size-full min-h-0 flex-col bg-background">
        {view === 'sessions' && sessions.length > 0 ? (
          <div className="flex min-h-0 flex-1 flex-col bg-black">
            <Suspense fallback={<div className="grid flex-1 place-items-center"><Spinner className="size-6" /></div>}>
              {sessions.map((session) => (
                <RdpSession
                  key={session.key}
                  tabKey={session.key}
                  connection={session.connection}
                  visible={view === 'sessions' && activeSession === session.key}
                  autoStart={session.autoStart}
                  attachSessionId={session.sessionId}
                  reconnectNonce={session.reconnectNonce}
                  onSessionIdChange={(sessionId) => {
                    commitSessions(sessionsRef.current.map((item) => item.key === session.key && item.sessionId !== sessionId ? { ...item, sessionId } : item));
                  }}
                  onPhaseChange={(connected) => {
                    if (sessionsRef.current.some((item) => item.key === session.key && item.connected !== connected)) {
                      commitSessions(sessionsRef.current.map((item) => item.key === session.key ? { ...item, connected } : item));
                    }
                  }}
                  onClose={() => closeSession(session.key, true)}
                  onDetach={() => void detachOpenSession(sessionsRef.current.find((item) => item.key === session.key) ?? session)}
                />
              ))}
            </Suspense>
          </div>
        ) : (
          <section className="flex min-h-0 flex-1 flex-col bg-background">
            <div className="shrink-0 bg-card">
              <div className="flex min-h-14 shrink-0 flex-wrap items-center gap-2.5 border-b bg-card px-4 py-2.5 max-[1050px]:px-2.5" title="独立会话可拖到主窗口顶部标签栏合并">
                <div className="mr-2 flex items-baseline gap-2 whitespace-nowrap max-[1050px]:hidden"><strong className="text-sm font-semibold">连接列表</strong><span className="text-xs tabular-nums text-muted-foreground">{filtered.length} / {connections.length}</span></div>
                <InputGroup className="min-w-44 max-w-md flex-1">
                  <InputGroupAddon align="inline-start"><SearchIcon /></InputGroupAddon>
                  <InputGroupInput id="desktop-search" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="搜索名称、主机、端口、账号、标签或备注" />
                  <InputGroupAddon align="inline-end">
                    {search && (
                      <InputGroupButton aria-label="清除搜索" onClick={() => setSearch('')}><XIcon /></InputGroupButton>
                    )}
                    <InputGroupButton
                      aria-label="快速搜索小窗"
                      title="打开快速连接搜索小窗（可在设置中配置全局快捷键）"
                      onClick={() => { void desktopApi.openQuickSearchWindow().catch((error) => notify.error(errorMessage(error))); }}
                    >
                      <ZapIcon />
                    </InputGroupButton>
                  </InputGroupAddon>
                </InputGroup>
                <Popover>
                  <PopoverTrigger
                    render={(
                      <Button variant="outline" className="w-36 shrink-0" aria-label="标签筛选" title="可多选，任一标签命中即显示；固定标签栏仍为单选">
                        <TagsIcon data-icon="inline-start" />
                        <span className="min-w-0 flex-1 truncate text-left">
                          {settings.selectedTags.length === 0 ? '全部标签' : settings.selectedTags.length === 1 ? settings.selectedTags[0] : `已选 ${settings.selectedTags.length} 项`}
                        </span>
                        <ChevronDownIcon data-icon="inline-end" />
                      </Button>
                    )}
                  />
                  <PopoverContent align="start" className="w-56 gap-1 p-2">
                    <div className="max-h-56 overflow-y-auto">
                      {tagItems.filter((item) => item.value !== 'all').map((item) => (
                        <label key={item.value} className="flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-xs hover:bg-accent">
                          <Checkbox
                            checked={settings.selectedTags.includes(item.value)}
                            onCheckedChange={() => toggleDropdownTag(item.value)}
                            aria-label={`筛选标签 ${item.value}`}
                          />
                          <span className="min-w-0 flex-1 truncate">{item.label}</span>
                        </label>
                      ))}
                      {tagItems.length <= 1 && <p className="px-2 py-3 text-center text-xs text-muted-foreground">暂无可用标签</p>}
                    </div>
                    {settings.selectedTags.length > 0 && (
                      <Button variant="ghost" size="xs" className="w-full" aria-label="清除多选筛选" onClick={() => setSelectedTagList([])}>清除筛选</Button>
                    )}
                  </PopoverContent>
                </Popover>
                <DropdownMenu>
                  <DropdownMenuTrigger
                    render={(
                      <Button variant="outline" size="default" className="ml-auto shrink-0" aria-label="设置">
                        <SettingsIcon data-icon="inline-start" />设置<ChevronDownIcon data-icon="inline-end" />
                      </Button>
                    )}
                  />
                  <DropdownMenuContent align="end" className="w-44">
                    <DropdownMenuItem aria-label="偏好设置" onClick={() => setSettingsOpen(true)}>
                      <SettingsIcon />偏好设置
                    </DropdownMenuItem>
                    <DropdownMenuItem aria-label="导入与备份" onClick={() => setImportDataOpen(true)}>
                      <DownloadIcon />导入与备份
                    </DropdownMenuItem>
                    <DropdownMenuItem aria-label="检查更新" onClick={() => void runUpdateCheck()}>
                      <RefreshCwIcon />检查更新
                    </DropdownMenuItem>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem aria-label="关于 CrabLink" onClick={() => setAboutOpen(true)}>
                      <InfoIcon />关于 CrabLink
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
                <Tooltip>
                  <TooltipTrigger render={<Button variant="outline" size="icon" className="shrink-0" aria-label={dark ? '切换亮色主题' : '切换暗色主题'} title={themeMode === 'system' ? '当前跟随系统主题，点击切换为固定模式' : undefined} onClick={(event) => { const nextDark = !dark; toggleThemeWithTransition(event, nextDark, () => setThemeMode(nextDark ? 'dark' : 'light')); }}>{dark ? <SunIcon /> : <MoonIcon />}</Button>} />
                  <TooltipContent>{dark ? '切换亮色主题' : '切换暗色主题'}</TooltipContent>
                </Tooltip>
                <Button className="shrink-0" onClick={() => openEditor()}><PlusIcon data-icon="inline-start" />新建连接</Button>
              </div>
              <TagFilterBar
                pinnedTags={settings.pinnedTags}
                tagsSummary={tagSummary}
                selectedTags={settings.selectedTags}
                onToggleTagFilter={toggleTagFilter}
                onTogglePinTag={togglePinTag}
                onReorderPinned={reorderPinnedTags}
                onClearTagFilter={() => setSelectedTagList([])}
                onAddPinnedTag={addPinnedTag}
                onRenameTag={openRenameTagDialog}
                onDeleteTag={setTagDeleteTarget}
              />
            </div>
            {loadError ? (
              <div className="grid flex-1 place-items-center p-6">
                <Empty>
                  <EmptyHeader><EmptyTitle>无法读取连接列表</EmptyTitle><EmptyDescription>{loadError}</EmptyDescription></EmptyHeader>
                  <EmptyContent><Button onClick={() => void load()}>重新加载</Button></EmptyContent>
                </Empty>
              </div>
            ) : (
              <ConnectionTable
                filtered={filtered}
                totalCount={connections.length}
                loading={loading}
                filterKey={`${search}|${settings.selectedTags.join('')}`}
                searchQuery={search}
                pinnedTags={settings.pinnedTags}
                availableTags={availableTags}
                onOpen={openDefaultConnection}
                onOpenMain={openMainConnection}
                onDetach={(connection) => void openSingleDetachedWindow(connection)}
                onCopy={(connection) => openEditor(connection, true)}
                onEdit={(connection) => openEditor(connection)}
                onDelete={(connection) => setDeleteTargets([connection])}
                onFilterTag={toggleTagFilter}
                onTogglePinTag={togglePinTag}
                onSaveInline={saveInlineConnection}
                onRenameTag={openRenameTagDialog}
                onDeleteTag={setTagDeleteTarget}
                onBatchOpen={handleBatchOpen}
                onBatchDelete={setDeleteTargets}
                onBatchUpdateTags={handleBatchUpdateTags}
                onCreateConnection={() => openEditor()}
                onImportData={() => setImportDataOpen(true)}
              />
            )}
            <footer className="flex h-8 shrink-0 items-center justify-between gap-4 border-t bg-muted/50 px-4 text-xs text-muted-foreground">
              <span className="flex items-center gap-3">
                <span className="flex items-center gap-1.5" data-testid="backend-health" data-healthy={backendHealthy === null ? 'unknown' : backendHealthy ? 'true' : 'false'}>
                  <span className={`size-1.5 rounded-full ${backendHealthy === false ? 'bg-red-500' : backendHealthy === null ? 'bg-muted-foreground/50' : 'bg-emerald-500'}`} aria-hidden="true" />
                  {backendHealthy === false ? '本地服务异常' : backendHealthy === null ? '正在检测本地服务' : '本地服务正常'}
                </span>
                {sessions.length > 0 && <span className="flex items-center gap-1 tabular-nums" title="已连接会话 / 打开的会话标签"><MonitorIcon className="size-3" />已连接 {sessions.filter((item) => item.connected).length} / {sessions.length} 个会话</span>}
              </span>
              <span className="flex items-center gap-1.5"><MonitorIcon className="size-3" />双击行快速连接 · 双击名称/标签列可直接修改 · Ctrl+T 新建 · Ctrl+Tab 切换会话</span>
            </footer>
          </section>
        )}
        {editor && (
          <ConnectionEditor
            key={`${editor === 'new' ? 'new' : editor.id}-${duplicate}`}
            connection={editor === 'new' ? undefined : editor}
            duplicate={duplicate}
            onClose={() => setEditor(null)}
            onSaved={() => {
              setEditor(null);
              void desktopApi.list().then((items) => {
                commitConnections(items);
                commitSessions(sessionsRef.current.map((s) => ({ ...s, connection: items.find((item) => item.id === s.connection.id) ?? s.connection })));
              }).catch(() => { void load(); });
            }}
          />
        )}
        <SettingsDialog open={settingsOpen} onOpenChange={setSettingsOpen} settings={settings} onUpdate={updateSettings} themeMode={themeMode} onThemeModeChange={setThemeMode} />
        <ImportDataDialog open={importDataOpen} onOpenChange={setImportDataOpen} onImported={() => { void load(); }} />
        <AboutDialog open={aboutOpen} onOpenChange={setAboutOpen} />
        <UpdateDialog
          open={updateOpen}
          onOpenChange={setUpdateOpen}
          phase={updatePhase}
          info={updateInfo}
          currentVersion={currentVersion}
          error={updateError}
          progress={updateProgress}
          onRecheck={() => void runUpdateCheck()}
          onInstall={() => void runInstallUpdate()}
        />

        <AlertDialog open={closeDialogOpen} onOpenChange={(open) => { if (!open && !closeBusy) setCloseDialogOpen(false); }}>
          <AlertDialogContent data-slot="close-action-dialog">
            <AlertDialogHeader>
              <AlertDialogTitle>关闭主窗口</AlertDialogTitle>
              <AlertDialogDescription>
                退出程序将断开所有远程连接并关闭应用；最小化到系统托盘可让主窗口收起到右下角托盘图标中，随时点击托盘图标恢复。
              </AlertDialogDescription>
            </AlertDialogHeader>
            <div className="flex items-center gap-2">
              <Checkbox id="remember-close-action" aria-label="记住本次选择" checked={closeRemember} onCheckedChange={(checked) => setCloseRemember(checked === true)} />
              <label htmlFor="remember-close-action" className="cursor-pointer select-none text-sm text-muted-foreground">记住本次选择（可在设置中修改）</label>
            </div>
            <AlertDialogFooter>
              <AlertDialogCancel disabled={closeBusy} onClick={() => setCloseDialogOpen(false)}>取消</AlertDialogCancel>
              <Button variant="outline" disabled={closeBusy} onClick={() => void performCloseAction('tray', closeRemember)}>最小化到托盘</Button>
              <Button variant="destructive" disabled={closeBusy} onClick={() => void performCloseAction('exit', closeRemember)}>退出程序</Button>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>

        <AlertDialog open={deleteTargets.length > 0} onOpenChange={(open, details) => { if (!open && !deleting && details.reason !== 'outside-press') setDeleteTargets([]); }}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>
                {deleteTargets.length === 1 ? `删除“${deleteTargets[0].name}”？` : `批量删除 ${deleteTargets.length} 个连接？`}
              </AlertDialogTitle>
              <AlertDialogDescription>本地数据库中的连接配置和已保存密码将被移除，远程主机不受影响。已打开的对应会话将被关闭。</AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <Button variant="outline" onClick={() => setDeleteTargets([])} disabled={deleting}>取消</Button>
              <Button variant="destructive" onClick={() => void confirmDelete()} disabled={deleting}>
                {deleting && <Spinner aria-hidden="true" data-icon="inline-start" />}
                删除
              </Button>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>

        <Dialog open={tagRenameSource !== null} onOpenChange={(open) => { if (!open && !tagBusy) setTagRenameSource(null); }}>
          <DialogContent className="sm:max-w-sm">
            <DialogHeader>
              <DialogTitle>重命名标签“{tagRenameSource}”</DialogTitle>
              <DialogDescription>将同步修改所有包含该标签的连接（共 {tagRenameSource ? connections.filter((item) => item.tags.includes(tagRenameSource)).length : 0} 台），若目标名称已存在会自动合并。连接密码不受影响。</DialogDescription>
            </DialogHeader>
            <form onSubmit={(event) => { event.preventDefault(); void confirmRenameTag(); }}>
              <Input
                value={tagRenameDraft}
                aria-label="新标签名称"
                placeholder="输入新的标签名称"
                aria-invalid={Boolean(tagRenameError)}
                disabled={tagBusy}
                autoFocus
                onChange={(event) => { setTagRenameDraft(event.target.value); setTagRenameError(''); }}
              />
              {tagRenameError && <p className="mt-2 text-xs text-destructive">{tagRenameError}</p>}
            </form>
            <DialogFooter>
              <Button variant="outline" onClick={() => setTagRenameSource(null)} disabled={tagBusy}>取消</Button>
              <Button onClick={() => void confirmRenameTag()} disabled={tagBusy || !tagRenameDraft.trim()}>
                {tagBusy && <Spinner aria-hidden="true" data-icon="inline-start" />}
                确认重命名
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>

        <AlertDialog open={tagDeleteTarget !== null} onOpenChange={(open) => { if (!open && !tagBusy) setTagDeleteTarget(null); }}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>删除标签“{tagDeleteTarget}”？</AlertDialogTitle>
              <AlertDialogDescription>
                将从所有包含该标签的连接（{tagDeleteTarget ? connections.filter((item) => item.tags.includes(tagDeleteTarget)).length : 0} 台）中移除该标签，并取消其常用固定与筛选。连接本身不会被删除。
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <Button variant="outline" onClick={() => setTagDeleteTarget(null)} disabled={tagBusy}>取消</Button>
              <Button variant="destructive" aria-label="确认删除标签" onClick={() => void confirmDeleteTag()} disabled={tagBusy}>
                {tagBusy && <Spinner aria-hidden="true" data-icon="inline-start" />}
                删除标签
              </Button>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </main>
    </WindowFrame>
  );
}
