import { MonitorIcon, SearchIcon } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import { Spinner } from '@/components/ui/spinner';
import { desktopApi, errorMessage, type Connection } from '@/api';
import { listenSafe } from '@/lib/appEvents';
import { completeTagQuery, filterQuickSearchConnections } from '@/lib/quickSearch';
import { loadDesktopSettings } from '@/lib/settings';
import { applyThemeClass, loadThemeMode, resolveDark, systemPrefersDark } from '@/lib/theme';
import { currentNativeWindow } from '../nativeWindow';
import { openInExistingSessionHost } from '../nativeDocking';

function applyCurrentTheme() {
  const mode = loadThemeMode();
  applyThemeClass(resolveDark(mode, systemPrefersDark()));
}

async function hideSelf() {
  const win = currentNativeWindow();
  if (win) await win.hide().catch(() => undefined);
}

export default function QuickSearchWindow() {
  const [connections, setConnections] = useState<Connection[]>([]);
  const [loading, setLoading] = useState(true);
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const [error, setError] = useState('');
  const [launching, setLaunching] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const launchingRef = useRef(false);

  const { items, activeTagPrefix, tagSuggestions } = useMemo(
    () => filterQuickSearchConnections(connections, query),
    [connections, query],
  );

  const refresh = useCallback(async () => {
    try {
      const list = await desktopApi.list();
      setConnections(list);
      setError('');
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setLoading(false);
    }
  }, []);

  // 主题同步：首次挂载、系统主题变化以及每次小窗被呼出时应用最新主题设置。
  useEffect(() => {
    applyCurrentTheme();
    const media = window.matchMedia?.('(prefers-color-scheme: dark)');
    const onSystemChange = () => applyCurrentTheme();
    media?.addEventListener('change', onSystemChange);
    const onStorage = (event: StorageEvent) => {
      if (event.key === 'crablink-desktop-theme') applyCurrentTheme();
    };
    window.addEventListener('storage', onStorage);
    return () => {
      media?.removeEventListener('change', onSystemChange);
      window.removeEventListener('storage', onStorage);
    };
  }, []);

  // 每次呼出（或首次挂载）：刷新连接列表、重置输入并聚焦全选。
  useEffect(() => {
    let timer: number | undefined;
    const activate = () => {
      applyCurrentTheme();
      if ('__TAURI_INTERNALS__' in window) {
        void desktopApi.notifyQuickSearchShown().catch(() => undefined);
      }
      void refresh();
      timer = window.setTimeout(() => {
        inputRef.current?.focus();
        inputRef.current?.select();
      }, 20);
    };
    activate();

    const unlisten = listenSafe<unknown>('quick-search:shown', activate);

    // 首次构建时后端以隐藏窗口创建，待首帧提交后显示并置前，避免白屏闪烁。
    const win = currentNativeWindow();
    if (win) {
      window.setTimeout(() => {
        void (async () => {
          const visible = await win.isVisible().catch(() => false);
          if (!visible) {
            await win.show().catch(() => undefined);
            await win.setFocus().catch(() => undefined);
            if ('__TAURI_INTERNALS__' in window) {
              await desktopApi.notifyQuickSearchShown().catch(() => undefined);
            }
          }
          inputRef.current?.focus();
        })();
      }, 30);
    }

    return () => {
      if (timer !== undefined) window.clearTimeout(timer);
      void unlisten.then((cleanup) => cleanup()).catch(() => undefined);
    };
  }, [refresh]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query]);

  useEffect(() => {
    const activeRow = listRef.current?.querySelector<HTMLElement>(`[data-quick-index="${activeIndex}"]`);
    activeRow?.scrollIntoView({ block: 'nearest' });
  }, [activeIndex, items.length]);

  const launch = useCallback(async (connection: Connection | undefined, forceMainWindow: boolean) => {
    if (!connection || launchingRef.current) return;
    launchingRef.current = true;
    setLaunching(true);
    setError('');
    try {
      if (forceMainWindow || !loadDesktopSettings().defaultOpenDetached) {
        // 先通知后端唤起主窗口并广播连接请求，再收起搜索小窗。
        await desktopApi.openConnectionInMainWindow(connection.id);
      } else {
        const reused = await openInExistingSessionHost(connection.id);
        if (!reused) await desktopApi.detachRdp(connection.id, { sessionHost: true });
      }
      await hideSelf();
    } catch (err) {
      setError(errorMessage(err));
      await refresh();
    } finally {
      launchingRef.current = false;
      setLaunching(false);
    }
  }, [refresh]);

  const handleKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      if (items.length > 0) setActiveIndex((index) => (index + 1) % items.length);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      if (items.length > 0) setActiveIndex((index) => (index - 1 + items.length) % items.length);
    } else if (event.key === 'Tab') {
      event.preventDefault();
      if (activeTagPrefix !== null && tagSuggestions.length > 0) {
        setQuery(completeTagQuery(query, tagSuggestions[0]));
      } else if (items.length > 0) {
        const delta = event.shiftKey ? -1 : 1;
        setActiveIndex((index) => (index + delta + items.length) % items.length);
      }
    } else if (event.key === 'Enter') {
      event.preventDefault();
      void launch(items[activeIndex] ?? items[0], event.shiftKey);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      void hideSelf();
    }
  };

  return (
    <div className="flex h-dvh w-screen flex-col overflow-hidden bg-popover text-popover-foreground ring-1 ring-border ring-inset">
      <div className="shrink-0 border-b border-border p-3 pb-2.5" data-tauri-drag-region>
        <div className="relative flex items-center">
          <SearchIcon className="pointer-events-none absolute left-3 size-4 text-muted-foreground" aria-hidden="true" />
          <Input
            ref={inputRef}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={handleKeyDown}
            placeholder="输入关键词或 '#' + 标签名或 Tab 键"
            aria-label="快速搜索连接"
            autoComplete="off"
            autoCorrect="off"
            spellCheck={false}
            className="h-11 pl-9 pr-16 text-base"
          />
          <span className="pointer-events-none absolute right-3 text-xs font-medium text-muted-foreground">RDP</span>
        </div>
        {activeTagPrefix !== null && tagSuggestions.length > 0 && (
          <div className="mt-2 flex flex-wrap items-center gap-1.5" aria-label="标签补全建议">
            <span className="text-xs text-muted-foreground">Tab 补全：</span>
            {tagSuggestions.slice(0, 8).map((tag) => (
              <Badge
                key={tag}
                variant="outline"
                className="cursor-pointer hover:bg-accent"
                onClick={() => {
                  setQuery(completeTagQuery(query, tag));
                  inputRef.current?.focus();
                }}
              >
                #{tag}
              </Badge>
            ))}
          </div>
        )}
      </div>

      <div ref={listRef} className="min-h-0 flex-1 overflow-y-auto p-1.5" role="listbox" aria-label="匹配连接列表">
        {loading ? (
          <div className="flex h-full items-center justify-center gap-2 text-sm text-muted-foreground">
            <Spinner className="size-4" />正在加载连接…
          </div>
        ) : items.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center gap-1 text-sm text-muted-foreground">
            <p>没有匹配的 RDP 连接</p>
            {query && <p className="text-xs">试试名称、IP、账号或 #标签</p>}
          </div>
        ) : (
          items.map((item, index) => {
            const selected = index === activeIndex;
            return (
              <div
                key={item.id}
                role="option"
                aria-selected={selected}
                data-quick-index={index}
                className={`flex cursor-pointer select-none items-center gap-3 rounded-md px-3 py-2.5 ${
                  selected
                    ? 'bg-primary text-primary-foreground'
                    : 'text-foreground hover:bg-accent/60'
                }`}
                onMouseEnter={() => setActiveIndex(index)}
                onClick={() => setActiveIndex(index)}
                onDoubleClick={() => void launch(item, false)}
              >
                <div className={`flex size-8 shrink-0 items-center justify-center rounded ${selected ? 'bg-primary-foreground/15' : 'bg-muted'}`}>
                  <MonitorIcon className={`size-4 ${selected ? 'text-primary-foreground' : 'text-muted-foreground'}`} />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center justify-between gap-3">
                    <span className="truncate text-sm font-medium" title={item.name}>{item.name || '(未命名)'}</span>
                    <span className={`shrink-0 text-[11px] font-semibold tracking-wider ${selected ? 'text-primary-foreground/85' : 'text-muted-foreground'}`}>RDP</span>
                  </div>
                  <div className="mt-0.5 flex items-center justify-between gap-3 text-xs">
                    <span className={`truncate font-mono ${selected ? 'text-primary-foreground/80' : 'text-muted-foreground'}`}>
                      {item.host}:{item.port}{item.username ? ` (${item.username})` : ''}
                    </span>
                    {item.tags.length > 0 && (
                      <span className={`max-w-56 shrink-0 truncate ${selected ? 'text-primary-foreground/80' : 'text-muted-foreground'}`}>
                        {item.tags.map((tag) => `#${tag}`).join(' ')}
                      </span>
                    )}
                  </div>
                </div>
              </div>
            );
          })
        )}
      </div>

      <div className="flex shrink-0 items-center justify-between gap-2 border-t border-border bg-muted/40 px-3 py-1.5 text-[11px] text-muted-foreground">
        <span className="truncate">
          {error ? <span className="text-destructive">{error}</span> : launching ? '正在打开连接…' : '↑↓ 选择 · Tab 补全标签 · Enter 连接 · Shift+Enter 主窗口打开 · Esc 收起'}
        </span>
        <span className="shrink-0 tabular-nums">{items.length} 项</span>
      </div>
    </div>
  );
}
