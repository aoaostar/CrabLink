import { PanelTopIcon } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { Button } from '@/components/ui/button';
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from '@/components/ui/empty';
import { Spinner } from '@/components/ui/spinner';
import { notify } from '@/lib/notify';
import { applyThemeClass, loadThemeMode, systemPrefersDark } from '@/lib/theme';
import { currentNativeWindow, revealDetachedWindowAfterMount } from '../nativeWindow';
import { AdoptHandoffCoordinator } from '../adoptHandoff';
import {
  acquireDragChipWindow,
  focusCurrentNativeWindow,
  notifyReattachCompleted,
  onAttachTabRequested,
  onOpenSessionTabRequested,
  onReattachCompleted,
  onTabDropHoverChange,
  releaseDragPreviewWindow,
  requestReattach,
  sendTabToWindow,
} from '../nativeDocking';
import { useTabPointerDrag, type PointerTabItem, type TabDropOutcome } from '../tabDrag';
import { desktopApi, errorMessage, type Connection } from '../api';
import RdpSession from './RdpSession';
import ConnectionEditor from './ConnectionEditor';
import SessionTabBar from './SessionTabBar';
import WindowFrame from './WindowFrame';

interface DetachedTab {
  key: string;
  connectionId: string;
  sessionId?: string;
  connection: Connection | null;
  error: string;
  preview?: boolean;
  connected?: boolean;
  reconnectNonce?: number;
}

export default function DetachedSessionWindow({ id, initialSessionId, tearoff = false }: { id: string; initialSessionId?: string; tearoff?: boolean }) {
  const initialKeyRef = useRef<string | null>(null);
  if (!initialKeyRef.current) initialKeyRef.current = crypto.randomUUID();
  const initialKey = initialKeyRef.current;
  const [tabs, setTabs] = useState<DetachedTab[]>(() => [{
    key: initialKey,
    connectionId: id,
    ...(initialSessionId ? { sessionId: initialSessionId } : {}),
    connection: null,
    error: '',
    preview: tearoff,
    connected: Boolean(initialSessionId && !tearoff),
  }]);
  const [activeKey, setActiveKey] = useState(initialKey);
  const [dropHover, setDropHover] = useState(false);
  const [editingConnection, setEditingConnection] = useState<Connection | null>(null);
  const tabsRef = useRef(tabs);
  const activeKeyRef = useRef(activeKey);
  const adoptedRef = useRef(!tearoff);
  const tabsClosedForExitRef = useRef(false);
  const adoptHandoffRef = useRef<AdoptHandoffCoordinator | null>(null);
  tabsRef.current = tabs;
  activeKeyRef.current = activeKey;
  const stripRef = useRef<HTMLDivElement>(null);
  const handledOpenRequestIdsRef = useRef<Set<string>>(new Set());

  const nativeWindow = useMemo(() => currentNativeWindow(), []);
  const closeWindow = useCallback(() => {
    if (!nativeWindow) return;
    // Programmatic close uses destroy() so CloseRequested interception cannot leave an empty window behind.
    if (typeof nativeWindow.destroy === 'function') void nativeWindow.destroy().catch(() => undefined);
    else void nativeWindow.close().catch(() => undefined);
  }, [nativeWindow]);

  const stopTabSession = useCallback((tab: DetachedTab) => {
    if (tab.sessionId && (!tab.preview || adoptedRef.current)) {
      void desktopApi.stopRdp(tab.sessionId).catch(() => undefined);
    }
  }, []);

  const commitTabs = useCallback((next: DetachedTab[]) => {
    tabsRef.current = next;
    setTabs(next);
  }, []);

  const closeTab = useCallback((tabKey: string, stop = true) => {
    const current = tabsRef.current;
    const index = current.findIndex((tab) => tab.key === tabKey);
    const target = current[index];
    if (!target) return;
    const next = current.filter((tab) => tab.key !== tabKey);
    if (stop) stopTabSession(target);
    if (next.length === 0) {
      commitTabs([]);
      closeWindow();
      return;
    }
    commitTabs(next);
    if (activeKeyRef.current === tabKey) {
      setActiveKey(next[Math.min(index, next.length - 1)].key);
    }
  }, [closeWindow, commitTabs, stopTabSession]);

  // Safety net: an emptied detached window should never remain open on the desktop.
  useEffect(() => {
    if (tabs.length === 0) closeWindow();
  }, [tabs.length, closeWindow]);

  useEffect(() => {
    const mode = loadThemeMode();
    applyThemeClass(mode === 'system' ? systemPrefersDark() : mode === 'dark');
    if (mode !== 'system' || typeof window.matchMedia !== 'function') return;
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    const listener = (event: MediaQueryListEvent) => applyThemeClass(event.matches);
    media.addEventListener('change', listener);
    return () => media.removeEventListener('change', listener);
  }, []);
  // 独立窗口快捷键：Ctrl+W 关闭当前标签，Ctrl+Tab / Ctrl+Shift+Tab 循环切换。
  useEffect(() => {
    const listener = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey) return;
      const key = event.key.toLowerCase();
      if (key === 'w') {
        event.preventDefault();
        if (activeKeyRef.current) closeTab(activeKeyRef.current, true);
      } else if (event.key === 'Tab' && tabsRef.current.length > 1) {
        event.preventDefault();
        const tabs = tabsRef.current;
        const index = tabs.findIndex((tab) => tab.key === activeKeyRef.current);
        const direction = event.shiftKey ? -1 : 1;
        const next = tabs[(index + direction + tabs.length) % tabs.length] ?? tabs[0];
        setActiveKey(next.key);
      }
    };
    window.addEventListener('keydown', listener);
    return () => window.removeEventListener('keydown', listener);
  }, [closeTab]);
  useEffect(() => revealDetachedWindowAfterMount(tearoff), [tearoff]);

  useEffect(() => {
    let active = true;
    void desktopApi.get(id).then((value) => {
      if (!active) return;
      commitTabs(tabsRef.current.map((tab) => tab.key === initialKey ? { ...tab, connection: value, error: '' } : tab));
    }).catch((cause) => {
      if (!active) return;
      commitTabs(tabsRef.current.map((tab) => tab.key === initialKey ? { ...tab, error: errorMessage(cause) } : tab));
    });
    return () => { active = false; };
  }, [id, initialKey, commitTabs]);

  // Registers the reliable adopt handshake once and only re-sends ack after the tab is committed.
  useEffect(() => {
    const coordinator = new AdoptHandoffCoordinator({
      onReceiveAdopt: async ({ connectionId, sessionId }) => {
        if (!tearoff) return false;
        const existing = tabsRef.current.find((tab) => tab.preview && tab.connectionId === connectionId)
          ?? tabsRef.current.find((tab) => tab.preview);
        if (!existing) return false;
        const connection = existing.connection ?? await desktopApi.get(connectionId);
        const nextSessionId = sessionId ?? existing.sessionId;
        commitTabs(tabsRef.current.map((tab) => tab.key === existing.key
          ? {
              ...tab,
              connection,
              ...(nextSessionId ? { sessionId: nextSessionId } : {}),
              preview: false,
              connected: Boolean(nextSessionId),
            }
          : tab));
        setActiveKey(existing.key);
        adoptedRef.current = true;
        // Tear-off previews were click-through while following the cursor; restore input now.
        if (nativeWindow && typeof nativeWindow.setIgnoreCursorEvents === 'function') {
          await nativeWindow.setIgnoreCursorEvents(false).catch(() => undefined);
        }
        await focusCurrentNativeWindow();
        return true;
      },
    });
    coordinator.start();
    adoptHandoffRef.current = coordinator;
    return () => {
      adoptHandoffRef.current = null;
      coordinator.dispose();
    };
  }, [commitTabs, nativeWindow, tearoff]);

  useEffect(() => {
    let disposed = false;
    let unlistenMerged: (() => void) | undefined;
    let unlistenAttach: (() => void) | undefined;
    let unlistenOpenSession: (() => void) | undefined;
    let unlistenHover: (() => void) | undefined;

    void onTabDropHoverChange((active) => { if (!disposed) setDropHover(active); }).then((cleanup) => { if (disposed) cleanup(); else unlistenHover = cleanup; });

    void onReattachCompleted((payload) => {
      // Session now lives in the target window; remove locally without stopping it.
      if (payload.tabKey) closeTab(payload.tabKey, false);
      else {
        for (const tab of tabsRef.current) stopTabSession(tab);
        commitTabs([]);
        closeWindow();
      }
    }).then((cleanup) => { if (disposed) cleanup(); else unlistenMerged = cleanup; }).catch((cause) => notify.error(errorMessage(cause)));

    void onAttachTabRequested(({ connectionId, sourceLabel, sourceTabKey, sessionId }) => {
      void (async () => {
        try {
          const connection = await desktopApi.get(connectionId);
          if (disposed) return;
          const newTab: DetachedTab = {
            key: crypto.randomUUID(),
            connectionId,
            ...(sessionId ? { sessionId } : {}),
            connection,
            error: '',
            connected: Boolean(sessionId),
          };
          commitTabs([...tabsRef.current, newTab]);
          setActiveKey(newTab.key);
          await focusCurrentNativeWindow();
          await notifyReattachCompleted(sourceLabel, sourceTabKey);
        } catch (cause) {
          notify.error(errorMessage(cause));
        }
      })();
    }).then((cleanup) => { if (disposed) cleanup(); else unlistenAttach = cleanup; }).catch((cause) => notify.error(errorMessage(cause)));

    // Requests from the main window (or another sender) open as new tabs in THIS window.
    // Deduped by requestId because the sender retries briefly to cover initial window boot.
    void onOpenSessionTabRequested(({ connectionId, requestId }) => {
      const seen = handledOpenRequestIdsRef.current;
      if (requestId) {
        if (seen.has(requestId)) return;
        seen.add(requestId);
        if (seen.size > 200) {
          const oldest = seen.values().next().value;
          if (oldest) seen.delete(oldest);
        }
      }
      void (async () => {
        try {
          const connection = await desktopApi.get(connectionId);
          if (disposed) return;
          const newTab: DetachedTab = {
            key: crypto.randomUUID(),
            connectionId,
            connection,
            error: '',
          };
          commitTabs([...tabsRef.current, newTab]);
          setActiveKey(newTab.key);
          await focusCurrentNativeWindow();
        } catch (cause) {
          if (requestId) handledOpenRequestIdsRef.current.delete(requestId);
          notify.error(errorMessage(cause));
        }
      })();
    }).then((cleanup) => { if (disposed) cleanup(); else unlistenOpenSession = cleanup; }).catch((cause) => notify.error(errorMessage(cause)));

    return () => {
      disposed = true;
      unlistenMerged?.();
      unlistenAttach?.();
      unlistenOpenSession?.();
      unlistenHover?.();
    };
  }, [closeTab, closeWindow, commitTabs, stopTabSession]);

  // Stop owned RDP sessions when the user closes the OS window via Alt+F4 or taskbar close.
  useEffect(() => {
    if (!nativeWindow) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void nativeWindow.onCloseRequested(() => {
      if (tabsClosedForExitRef.current) return;
      tabsClosedForExitRef.current = true;
      for (const tab of tabsRef.current) stopTabSession(tab);
    }).then((cleanup) => { if (disposed) cleanup(); else unlisten = cleanup; }).catch(() => undefined);
    return () => { disposed = true; unlisten?.(); };
  }, [nativeWindow, stopTabSession]);

  const mergeTab = useCallback(async (tab: DetachedTab) => {
    try {
      await requestReattach(tab.connectionId, tab.key, tab.sessionId);
    } catch (cause) {
      notify.error(errorMessage(cause));
    }
  }, []);

  const mergeActiveTab = useCallback(() => {
    const active = tabsRef.current.find((tab) => tab.key === activeKeyRef.current) ?? tabsRef.current[0];
    if (active) void mergeTab(active);
  }, [mergeTab]);

  const reorderTabs = useCallback((activeTabKey: string, targetKey: string) => {
    const current = tabsRef.current;
    const from = current.findIndex((tab) => tab.key === activeTabKey);
    const to = current.findIndex((tab) => tab.key === targetKey);
    if (from < 0 || to < 0 || from === to) return;
    const next = [...current];
    const [moved] = next.splice(from, 1);
    next.splice(to, 0, moved);
    commitTabs(next);
  }, [commitTabs]);

  const createTearOffWindow = useCallback((item: PointerTabItem, grabPhysical: { x: number; y: number }) => {
    return acquireDragChipWindow(item.label, grabPhysical.x, grabPhysical.y, true);
  }, []);

  const handleDrop = useCallback(async (outcome: TabDropOutcome) => {
    if (!outcome.tornOff) return;
    const sourceTab = tabsRef.current.find((tab) => tab.key === outcome.item.key);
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
        notify.warning('窗口接管组件尚未就绪，标签已保留在当前窗口');
        return;
      }
      coordinator.startSend({
        targetLabel: targetWindow,
        connectionId: sourceTab.connectionId,
        ...(sessionId ? { sessionId } : {}),
        onAck: () => closeTab(sourceTab.key, false),
        onTimeout: () => notify.warning('新窗口未能接管会话，标签已保留在当前窗口'),
      });
    } else if (!outcome.tempLabel) {
      notify.error('独立会话窗口未能创建，标签已保留在当前窗口');
    }
  }, [closeTab]);

  // Tab drags always carry the TAB (merge into another window or drop on desktop);
  // moving the OS window itself is done via native drag on the header blank area.
  const { draggingKey, onTabPointerDown } = useTabPointerDrag({
    stripRef,
    createTearOffWindow,
    onReorder: reorderTabs,
    onDrop: handleDrop,
  });

  const handlePointerDown = useCallback((event: ReactPointerEvent<HTMLDivElement>, item: PointerTabItem) => {
    const tab = tabsRef.current.find((entry) => entry.key === item.key);
    if (tab?.preview) return;
    onTabPointerDown(event, item);
  }, [onTabPointerDown]);

  const activeTab = tabs.find((tab) => tab.key === activeKey) ?? tabs[0];

  const reconnectTab = useCallback((tabKey: string) => {
    commitTabs(tabsRef.current.map((tab) => tab.key === tabKey ? { ...tab, reconnectNonce: (tab.reconnectNonce ?? 0) + 1 } : tab));
    setActiveKey(tabKey);
  }, [commitTabs]);

  const editTabConnection = useCallback(async (connectionId: string) => {
    try {
      const value = await desktopApi.get(connectionId);
      setEditingConnection(value);
    } catch (cause) {
      notify.error(errorMessage(cause));
    }
  }, []);

  const refreshOpenTabConnections = useCallback(async () => {
    const ids = [...new Set(tabsRef.current.map((tab) => tab.connectionId))];
    const results = await Promise.all(ids.map((connectionId) => desktopApi.get(connectionId).catch(() => null)));
    const byId = new Map<string, Connection>();
    results.forEach((item) => { if (item) byId.set(item.id, item); });
    commitTabs(tabsRef.current.map((tab) => {
      const fresh = byId.get(tab.connectionId);
      return fresh ? { ...tab, connection: fresh } : tab;
    }));
  }, [commitTabs]);

  const tabStrip = (
    <SessionTabBar
      variant="detached"
      tabs={tabs.map((tab) => ({
        key: tab.key,
        connectionId: tab.connectionId,
        ...(tab.sessionId ? { sessionId: tab.sessionId } : {}),
        label: tab.connection?.name ?? '加载会话',
        ...(tab.connection?.host ? { host: tab.connection.host } : {}),
        connected: tab.connected,
        preview: tab.preview,
        width: tab.connection?.width,
        height: tab.connection?.height,
      }))}
      activeKey={activeTab?.key ?? ''}
      dropHover={dropHover}
      draggingKey={draggingKey}
      stripRef={stripRef}
      onTabPointerDown={handlePointerDown}
      onSelect={setActiveKey}
      onClose={(key) => closeTab(key, true)}
      onReconnect={reconnectTab}
      onEditConnection={(connectionId) => { void editTabConnection(connectionId); }}
      onMergeTab={(key) => {
        const target = tabsRef.current.find((tab) => tab.key === key);
        if (target) void mergeTab(target);
      }}
      onOpenConnection={(connection) => {
        const tab: DetachedTab = { key: crypto.randomUUID(), connectionId: connection.id, connection, error: '' };
        commitTabs([...tabsRef.current, tab]);
        setActiveKey(tab.key);
      }}
    />
  );

  return (
    <WindowFrame
      title={activeTab?.connection ? `${activeTab.connection.name} · 独立会话` : '独立 RDP 会话'}
      tab={tabs.length > 0 ? tabStrip : undefined}
      onClose={() => {
        for (const tab of tabsRef.current) stopTabSession(tab);
      }}
      rightActions={(
        <Button variant="ghost" size="icon-xs" aria-label="合并回主窗口" title="将当前标签合并回主窗口" className="mr-1 rounded-md" onClick={mergeActiveTab}>
          <PanelTopIcon />
        </Button>
      )}
    >
      <main className="flex size-full min-h-0 flex-col bg-background">
        {activeTab?.error && !activeTab.connection ? (
          <div className="grid flex-1 place-items-center">
            <Empty>
              <EmptyHeader><EmptyTitle>无法打开独立会话</EmptyTitle><EmptyDescription>{activeTab.error}</EmptyDescription></EmptyHeader>
              <EmptyContent><Button onClick={closeWindow}>关闭窗口</Button></EmptyContent>
            </Empty>
          </div>
        ) : (
          <div className="relative flex min-h-0 flex-1">
            {tabs.map((tab) => !tab.preview && tab.connection ? (
              <RdpSession
                key={tab.key}
                tabKey={tab.key}
                connection={tab.connection}
                visible={tab.key === activeTab?.key}
                autoStart={tab.connection.has_password}
                attachSessionId={tab.sessionId}
                reconnectNonce={tab.reconnectNonce}
                onSessionIdChange={(sessionId) => {
                  commitTabs(tabsRef.current.map((item) => item.key === tab.key && item.sessionId !== sessionId ? { ...item, sessionId } : item));
                }}
                onPhaseChange={(connected) => {
                  if (tabsRef.current.some((item) => item.key === tab.key && item.connected !== connected)) {
                    commitTabs(tabsRef.current.map((item) => item.key === tab.key ? { ...item, connected } : item));
                  }
                }}
                onClose={() => closeTab(tab.key, true)}
                onReattach={() => {
                  const current = tabsRef.current.find((item) => item.key === tab.key);
                  if (current) void mergeTab(current);
                }}
              />
            ) : null)}
            {activeTab?.preview && (
              <div className="flex flex-1 items-center gap-2 overflow-hidden bg-card px-3 text-xs text-muted-foreground select-none">
                <Spinner className="size-3.5 shrink-0" />
                <span className="min-w-0 truncate font-medium text-foreground">{activeTab.connection?.name ?? '会话标签'}</span>
                <span className="ml-auto shrink-0 text-[11px]">松手拆出 · 拖回标签栏取消</span>
              </div>
            )}
            {activeTab && !activeTab.connection && !activeTab.preview && (
              <div className="flex flex-1 flex-col items-center justify-center gap-3 text-sm text-muted-foreground">
                <Spinner className="size-6" />
                <span>正在加载连接配置</span>
              </div>
            )}
            {!activeTab && (
              <div className="flex flex-1 items-center justify-center">
                <Spinner className="size-6" />
              </div>
            )}
          </div>
        )}
        {editingConnection && (
          <ConnectionEditor
            key={editingConnection.id}
            connection={editingConnection}
            onClose={() => setEditingConnection(null)}
            onSaved={() => {
              setEditingConnection(null);
              void refreshOpenTabConnections();
            }}
          />
        )}
      </main>
    </WindowFrame>
  );
}
