import { Popover } from '@base-ui/react/popover';
import { ExternalLinkIcon, LayersIcon, MonitorIcon, PanelRightCloseIcon, PanelTopIcon, PencilIcon, PlusIcon, RefreshCwIcon, SearchIcon, ServerIcon, SquareXIcon, XIcon } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { Button } from '@/components/ui/button';
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuTrigger } from '@/components/ui/context-menu';
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group';
import { Separator } from '@/components/ui/separator';
import { Spinner } from '@/components/ui/spinner';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import { getThumbnail, useThumbnailVersion } from '@/lib/thumbnails';
import { desktopApi, type Connection } from '../api';
import { shouldSuppressTabClick, type PointerTabItem } from '../tabDrag';

export interface SessionTabViewModel {
  key: string;
  connectionId: string;
  sessionId?: string;
  label: string;
  host?: string;
  connected?: boolean;
  preview?: boolean;
  width?: number;
  height?: number;
}

export function toPointerTabItem(tab: SessionTabViewModel): PointerTabItem {
  return {
    key: tab.key,
    connectionId: tab.connectionId,
    ...(tab.sessionId ? { sessionId: tab.sessionId } : {}),
    label: tab.label,
    ...(tab.width ? { width: tab.width } : {}),
    ...(tab.height ? { height: tab.height } : {}),
  };
}

export default function SessionTabBar({
  tabs,
  activeKey,
  variant,
  viewingConnections = false,
  dropHover = false,
  draggingKey,
  stripRef,
  onTabPointerDown,
  onSelect,
  onClose,
  onOpenConnection,
  onShowConnections,
  onCreateConnection,
  onReconnect,
  onEditConnection,
  onMergeTab,
  onDetachTab,
}: {
  tabs: SessionTabViewModel[];
  activeKey: string;
  variant: 'main' | 'detached';
  viewingConnections?: boolean;
  dropHover?: boolean;
  draggingKey?: string | null;
  stripRef: RefObject<HTMLDivElement | null>;
  onTabPointerDown: (event: ReactPointerEvent<HTMLDivElement>, item: PointerTabItem) => void;
  onSelect: (key: string) => void;
  onClose: (key: string) => void;
  onOpenConnection: (connection: Connection) => void;
  onReconnect?: (key: string) => void;
  onEditConnection?: (connectionId: string) => void;
  onMergeTab?: (key: string) => void;
  onDetachTab?: (key: string) => void;
  onShowConnections?: () => void;
  onCreateConnection?: () => void;
}) {
  const [plusOpen, setPlusOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [connections, setConnections] = useState<Connection[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [previewState, setPreviewState] = useState<{ key: string; x: number; y: number } | null>(null);
  const previewTimerRef = useRef<number | null>(null);
  useThumbnailVersion();

  const hidePreview = () => {
    if (previewTimerRef.current !== null) { window.clearTimeout(previewTimerRef.current); previewTimerRef.current = null; }
    setPreviewState(null);
  };
  useEffect(() => () => { if (previewTimerRef.current !== null) window.clearTimeout(previewTimerRef.current); }, []);

  const schedulePreview = (tab: SessionTabViewModel, anchor: HTMLDivElement) => {
    if (tab.preview) return;
    if (previewTimerRef.current !== null) window.clearTimeout(previewTimerRef.current);
    previewTimerRef.current = window.setTimeout(() => {
      previewTimerRef.current = null;
      if (!getThumbnail(tab.key)) return;
      const rect = anchor.getBoundingClientRect();
      setPreviewState({ key: tab.key, x: Math.max(8, Math.min(rect.left, window.innerWidth - 336)), y: rect.bottom + 8 });
    }, 400);
  };

  useEffect(() => {
    if (!plusOpen || connections) return;
    let active = true;
    setLoading(true);
    desktopApi.list().then((items) => {
      if (active) setConnections(items.filter((item) => item.protocol === 'rdp'));
    }).catch(() => undefined).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [plusOpen, connections]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const source = connections ?? [];
    if (!q) return source.slice(0, 12);
    return source.filter((item) => [item.name, item.host, String(item.port), item.username, ...item.tags]
      .some((value) => value.toLowerCase().includes(q))).slice(0, 12);
  }, [connections, query]);

  const closeLabel = (tab: SessionTabViewModel) => variant === 'main'
    ? `关闭 ${tab.label}`
    : `关闭会话标签 ${tab.label}`;

  return (
    <div
      ref={stripRef}
      aria-label={variant === 'main' ? 'RDP 会话标签' : '独立会话标签'}
      className="flex min-w-0 flex-1 items-center gap-1"
    >
      {variant === 'main' ? (
        <Tooltip>
          <TooltipTrigger render={
            <Button variant={viewingConnections ? 'secondary' : 'ghost'} size="icon-xs" aria-label="连接列表" title="返回连接列表" onClick={() => onShowConnections?.()}>
              <ServerIcon />
            </Button>
          } />
          <TooltipContent>连接列表</TooltipContent>
        </Tooltip>
      ) : (
        <span className="ml-0.5 mr-1 flex size-5 shrink-0 items-center justify-center rounded-md bg-primary text-primary-foreground" aria-hidden="true">
          <MonitorIcon className="size-3" />
        </span>
      )}

      <div
        className={cn(
          'flex min-w-0 max-w-full items-center gap-0.5 overflow-x-auto py-0.5',
          dropHover && 'rounded-md ring-2 ring-ring/60 ring-inset bg-accent/40',
        )}
        onDragOver={(event) => { event.preventDefault(); }}
      >
        {tabs.map((tab) => {
          const isActive = tab.key === activeKey;
          return (
            <ContextMenu key={tab.key}>
              <ContextMenuTrigger
                render={(
                  <div
                    data-tab-key={tab.key}
                    data-native-drag="false"
                    draggable={false}
                    onDragStart={(event) => event.preventDefault()}
                    onPointerDown={(event) => { hidePreview(); onTabPointerDown(event as ReactPointerEvent<HTMLDivElement>, toPointerTabItem(tab)); }}
                    onPointerEnter={(event) => schedulePreview(tab, event.currentTarget)}
                    onPointerLeave={hidePreview}
                    onAuxClick={(event) => {
                      if (event.button === 1 && !tab.preview) { event.preventDefault(); hidePreview(); onClose(tab.key); }
                    }}
                    onContextMenu={() => { hidePreview(); onSelect(tab.key); }}
                    title={`${tab.label}${tab.host ? ` · ${tab.host}` : ''}（点击切换；右键更多操作；拖动到桌面弹出）`}
                    className={cn(
                      'group flex h-7 min-w-24 max-w-56 shrink-0 items-center gap-1.5 rounded-md px-2 text-xs select-none',
                      variant === 'detached' && 'detached-tab',
                      isActive
                        ? 'bg-background text-foreground shadow-xs ring-1 ring-border/60'
                        : 'text-muted-foreground hover:bg-background/60 hover:text-foreground',
                      draggingKey === tab.key && 'opacity-60 ring-2 ring-ring/50',
                    )}
                  />
                )}
              >
                <span className={cn('size-1.5 shrink-0 rounded-full', tab.preview ? 'bg-amber-500 animate-pulse' : tab.connected ? 'bg-emerald-500' : 'bg-muted-foreground/40')} aria-hidden="true" />
                <Button
                  variant="ghost"
                  size="xs"
                  data-tab-drag-handle="true"
                  className="h-auto min-w-0 flex-1 justify-start rounded-none px-0 py-0 font-normal hover:bg-transparent"
                  onClick={() => { if (!shouldSuppressTabClick()) onSelect(tab.key); }}
                >
                  <span className="truncate text-xs">{tab.label}</span>
                </Button>
                <Button
                  variant="ghost"
                  size="icon-xs"
                  aria-label={closeLabel(tab)}
                  title="关闭标签"
                  className={cn('size-4 rounded-sm text-muted-foreground hover:text-foreground', isActive ? 'opacity-80' : 'opacity-0 group-hover:opacity-100 focus-visible:opacity-100')}
                  onClick={(event) => { event.stopPropagation(); onClose(tab.key); }}
                >
                  <XIcon className="size-3" />
                </Button>
              </ContextMenuTrigger>
              <ContextMenuContent>
                {onReconnect && (
                  <ContextMenuItem aria-label={`重新连接 ${tab.label}`} onClick={() => onReconnect(tab.key)}>
                    <RefreshCwIcon />重新连接
                  </ContextMenuItem>
                )}
                {onEditConnection && (
                  <ContextMenuItem aria-label={`编辑连接 ${tab.label}`} onClick={() => onEditConnection(tab.connectionId)}>
                    <PencilIcon />编辑连接
                  </ContextMenuItem>
                )}
                {variant === 'detached' && onMergeTab && (
                  <ContextMenuItem aria-label={`合并回主窗口 ${tab.label}`} onClick={() => onMergeTab(tab.key)}>
                    <PanelTopIcon />合并回主窗口
                  </ContextMenuItem>
                )}
                {variant === 'main' && onDetachTab && (
                  <ContextMenuItem aria-label={`弹出独立窗口 ${tab.label}`} onClick={() => onDetachTab(tab.key)}>
                    <ExternalLinkIcon />弹出独立窗口
                  </ContextMenuItem>
                )}
                {(onReconnect || onEditConnection || (variant === 'detached' && onMergeTab) || (variant === 'main' && onDetachTab)) && <ContextMenuSeparator />}
                <ContextMenuItem disabled={tabs.length <= 1} aria-label={`关闭其他标签 ${tab.label}`} onClick={() => {
                  for (const other of tabs) {
                    if (other.key !== tab.key) onClose(other.key);
                  }
                }}>
                  <LayersIcon />关闭其他标签
                </ContextMenuItem>
                <ContextMenuItem
                  disabled={tabs.findIndex((item) => item.key === tab.key) >= tabs.length - 1}
                  aria-label={`关闭右侧标签 ${tab.label}`}
                  onClick={() => {
                    const index = tabs.findIndex((item) => item.key === tab.key);
                    for (const other of tabs.slice(index + 1)) onClose(other.key);
                  }}
                >
                  <PanelRightCloseIcon />关闭右侧标签
                </ContextMenuItem>
                <ContextMenuItem aria-label={`关闭全部标签 ${tab.label}`} onClick={() => {
                  for (const other of [...tabs]) onClose(other.key);
                }}>
                  <SquareXIcon />关闭全部标签
                </ContextMenuItem>
                <ContextMenuItem variant="destructive" aria-label={`关闭标签 ${tab.label}`} onClick={() => onClose(tab.key)}>
                  <XIcon />关闭标签
                </ContextMenuItem>
              </ContextMenuContent>
            </ContextMenu>
          );
        })}
        {dropHover && <span className="px-2 text-xs font-medium text-foreground whitespace-nowrap">松手合并到此处</span>}
      </div>

      <Popover.Root open={plusOpen} onOpenChange={(open) => { setPlusOpen(open); if (open) setQuery(''); }}>
        <Popover.Trigger render={
          <Button variant="ghost" size="icon-xs" aria-label="快速打开会话" title="快速打开新会话标签" className="shrink-0"><PlusIcon /></Button>
        } />
        <Popover.Portal>
          <Popover.Positioner side="bottom" align="start" sideOffset={6} className="z-50">
            <Popover.Popup className="w-80 rounded-xl border bg-popover p-3 text-popover-foreground shadow-xl outline-none">
              <div className="mb-2 flex items-center justify-between">
                <p className="text-xs font-semibold">打开 RDP 会话</p>
                <span className="text-[11px] text-muted-foreground">单击连接以新标签打开</span>
              </div>
              <InputGroup>
                <InputGroupAddon align="inline-start"><SearchIcon /></InputGroupAddon>
                <InputGroupInput value={query} onChange={(event) => setQuery(event.target.value)} placeholder="搜索名称、主机或账号" aria-label="搜索可连接主机" autoFocus />
              </InputGroup>
              <div className="mt-2 flex max-h-60 flex-col gap-0.5 overflow-y-auto">
                {loading && !connections && <div className="flex items-center justify-center py-6"><Spinner className="size-4" /></div>}
                {connections && filtered.length === 0 && <p className="py-4 text-center text-xs text-muted-foreground">没有匹配的连接</p>}
                {filtered.map((item) => (
                  <Button
                    key={item.id}
                    variant="ghost"
                    size="sm"
                    className="h-8 justify-start gap-2 px-2 font-normal"
                    onClick={() => { setPlusOpen(false); onOpenConnection(item); }}
                  >
                    <MonitorIcon className="size-3.5 shrink-0 text-muted-foreground" />
                    <span className="min-w-0 flex-1 truncate text-left">{item.name}</span>
                    <span className="max-w-28 shrink-0 truncate text-[11px] text-muted-foreground">{item.host}</span>
                  </Button>
                ))}
              </div>
              {(onShowConnections || onCreateConnection) && (
                <>
                  <Separator className="my-2" />
                  <div className="flex items-center justify-end gap-1.5">
                    {onShowConnections && <Button variant="outline" size="xs" onClick={() => { setPlusOpen(false); onShowConnections(); }}>打开连接列表</Button>}
                    {onCreateConnection && <Button variant="ghost" size="xs" onClick={() => { setPlusOpen(false); onCreateConnection(); }}>新建连接配置</Button>}
                  </div>
                </>
              )}
            </Popover.Popup>
          </Popover.Positioner>
        </Popover.Portal>
      </Popover.Root>

      {previewState && createPortal(
        <div
          data-testid="tab-thumbnail-preview"
          className="pointer-events-none fixed z-[100] w-80 overflow-hidden rounded-lg border bg-popover text-popover-foreground shadow-xl"
          style={{ left: previewState.x, top: previewState.y }}
        >
          <img src={getThumbnail(previewState.key)} alt="会话最新画面预览" className="block aspect-video w-full bg-black object-contain" />
          <p className="border-t px-2.5 py-1.5 text-[11px] text-muted-foreground">
            {tabs.find((item) => item.key === previewState.key)?.label ?? '会话'} · 最新画面预览
          </p>
        </div>,
        document.body,
      )}
    </div>
  );
}
