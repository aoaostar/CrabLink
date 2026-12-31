import { ArrowDownIcon, ArrowUpDownIcon, ArrowUpIcon, CopyIcon, DownloadIcon, ExternalLinkIcon, FilterIcon, MonitorIcon, NetworkIcon, PencilIcon, PinIcon, PinOffIcon, PlusIcon, SearchXIcon, ServerIcon, TagsIcon, TextCursorInputIcon, Trash2Icon } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardFooter } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { ContextMenu, ContextMenuCheckboxItem, ContextMenuContent, ContextMenuGroup, ContextMenuItem, ContextMenuSeparator, ContextMenuSub, ContextMenuSubContent, ContextMenuSubTrigger, ContextMenuTrigger } from '@/components/ui/context-menu';
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty';
import { Input } from '@/components/ui/input';
import { Pagination, PaginationContent, PaginationEllipsis, PaginationItem, PaginationLink, PaginationNext, PaginationPrevious } from '@/components/ui/pagination';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { Spinner } from '@/components/ui/spinner';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { cn } from '@/lib/utils';
import { mapWithConcurrency } from '@/lib/tagBatch';
import { desktopApi, errorMessage, type Connection } from '../api';
import { InlineNameEditor, InlineTagEditor } from './InlineCellEditors';

/** 在单元格文本中高亮第一处搜索命中。 */
function Highlight({ text, query }: { text: string; query: string }) {
  const q = query.trim().toLowerCase();
  if (!q) return <>{text}</>;
  const index = text.toLowerCase().indexOf(q);
  if (index < 0) return <>{text}</>;
  return (
    <>
      {text.slice(0, index)}
      <mark className="rounded-xs bg-amber-200/70 text-inherit dark:bg-amber-400/30">{text.slice(index, index + q.length)}</mark>
      {text.slice(index + q.length)}
    </>
  );
}

type SortField = 'name' | 'host' | 'last_used_at';
type SortDirection = 'asc' | 'desc';
type ColumnKey = 'name' | 'host' | 'username' | 'tags' | 'last_used_at' | 'action';
type ColumnWidths = Record<ColumnKey, number>;

interface ConnectionTableProps {
  filtered: Connection[];
  totalCount: number;
  loading: boolean;
  filterKey: string;
  /** 当前搜索词，用于结果高亮。 */
  searchQuery: string;
  pinnedTags: string[];
  availableTags: string[];
  onOpen: (connection: Connection) => void;
  onOpenMain: (connection: Connection) => void;
  onDetach: (connection: Connection) => void;
  onCopy: (connection: Connection) => void;
  onEdit: (connection: Connection) => void;
  onDelete: (connection: Connection) => void;
  onFilterTag: (tag: string) => void;
  onTogglePinTag: (tag: string) => void;
  onSaveInline: (id: string, patch: { name?: string; tags?: string[] }) => Promise<boolean>;
  onRenameTag: (tag: string) => void;
  onDeleteTag: (tag: string) => void;
  onBatchOpen: (connections: Connection[]) => void;
  onBatchDelete: (connections: Connection[]) => void;
  onBatchUpdateTags: (connections: Connection[], mode: 'add' | 'remove', tag: string) => Promise<void> | void;
  onCreateConnection: () => void;
  onImportData: () => void;
}

const PAGE_SIZE_ITEMS = [
  { label: '12 条/页', value: '12' },
  { label: '24 条/页', value: '24' },
  { label: '48 条/页', value: '48' },
];

const SELECT_COLUMN_WIDTH = 36;
const COLUMN_COUNT = 7;
export const COLUMN_WIDTHS_KEY = 'crablink-desktop:column-widths';

const DEFAULT_COLUMN_WIDTHS: ColumnWidths = {
  name: 220,
  host: 195,
  username: 155,
  tags: 240,
  last_used_at: 115,
  action: 100,
};

const MIN_COLUMN_WIDTHS: ColumnWidths = {
  name: 140,
  host: 130,
  username: 100,
  tags: 120,
  last_used_at: 100,
  action: 88,
};

const MAX_COLUMN_WIDTH = 800;
const COLUMN_LABELS: Record<ColumnKey, string> = {
  name: '连接名称',
  host: '主机地址',
  username: '登录账号',
  tags: '标签',
  last_used_at: '最近使用',
  action: '操作',
};

function clampColumnWidth(key: ColumnKey, value: number): number {
  const max = key === 'action' ? 200 : MAX_COLUMN_WIDTH;
  return Math.min(max, Math.max(MIN_COLUMN_WIDTHS[key], Math.round(value)));
}

function loadColumnWidths(): ColumnWidths {
  try {
    const raw = localStorage.getItem(COLUMN_WIDTHS_KEY);
    if (!raw) return { ...DEFAULT_COLUMN_WIDTHS };
    const parsed = JSON.parse(raw) as Partial<Record<ColumnKey, unknown>>;
    const result = { ...DEFAULT_COLUMN_WIDTHS };
    for (const key of Object.keys(DEFAULT_COLUMN_WIDTHS) as ColumnKey[]) {
      const value = parsed[key];
      if (typeof value === 'number' && Number.isFinite(value)) result[key] = clampColumnWidth(key, value);
    }
    return result;
  } catch {
    return { ...DEFAULT_COLUMN_WIDTHS };
  }
}

function ColumnResizeHandle({ column, width, onResize, onReset }: { column: ColumnKey; width: number; onResize: (width: number) => void; onReset: () => void }) {
  const [dragging, setDragging] = useState(false);
  const cleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => () => { cleanupRef.current?.(); }, []);

  const startDrag = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    cleanupRef.current?.();

    const startX = event.clientX;
    const startWidth = width;
    const onMove = (moveEvent: PointerEvent) => {
      onResize(clampColumnWidth(column, startWidth + moveEvent.clientX - startX));
    };
    const stop = () => {
      setDragging(false);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', stop);
      window.removeEventListener('pointercancel', stop);
      cleanupRef.current = null;
    };
    cleanupRef.current = stop;
    setDragging(true);
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', stop);
    window.addEventListener('pointercancel', stop);
  };

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={`调整${COLUMN_LABELS[column]}列宽`}
      aria-valuenow={width}
      aria-valuemin={MIN_COLUMN_WIDTHS[column]}
      aria-valuemax={column === 'action' ? 200 : MAX_COLUMN_WIDTH}
      tabIndex={0}
      title={`拖拽调整「${COLUMN_LABELS[column]}」列宽（左右方向键微调，双击恢复默认）`}
      className={cn(
        'absolute inset-y-0 right-0 z-10 w-1.5 cursor-col-resize touch-none select-none outline-none transition-colors hover:bg-ring/60 focus-visible:bg-ring',
        dragging && 'bg-ring',
      )}
      onPointerDown={startDrag}
      onClick={(event) => event.stopPropagation()}
      onDoubleClick={(event) => { event.stopPropagation(); onReset(); }}
      onKeyDown={(event) => {
        if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
          event.preventDefault();
          event.stopPropagation();
          const step = event.shiftKey ? 32 : 8;
          onResize(clampColumnWidth(column, width + (event.key === 'ArrowRight' ? step : -step)));
        } else if (event.key === 'Home') {
          event.preventDefault();
          onResize(MIN_COLUMN_WIDTHS[column]);
        }
      }}
    />
  );
}

function ConnectionTagBadge({
  connection,
  tag,
  pinned,
  onFilterTag,
  onTogglePinTag,
  onRenameTag,
  onDeleteTag,
  onRemoveFromConnection,
}: {
  connection: Connection;
  tag: string;
  pinned: boolean;
  onFilterTag: (tag: string) => void;
  onTogglePinTag: (tag: string) => void;
  onRenameTag: (tag: string) => void;
  onDeleteTag: (tag: string) => void;
  onRemoveFromConnection: (connection: Connection, tag: string) => void;
}) {
  return (
    <ContextMenu>
      <ContextMenuTrigger
        render={(
          <Badge
            variant="outline"
            className="max-w-28 cursor-pointer truncate hover:bg-accent"
            title={`左键按标签「${tag}」筛选；右键固定/重命名/删除该标签`}
            onClick={(event) => { event.stopPropagation(); onFilterTag(tag); }}
            onDoubleClick={(event) => event.stopPropagation()}
            onContextMenu={(event) => event.stopPropagation()}
          />
        )}
      >
        {tag}
      </ContextMenuTrigger>
      <ContextMenuContent>
        <ContextMenuItem aria-label={`筛选标签 ${tag}`} onClick={() => onFilterTag(tag)}>
          <FilterIcon />按「{tag}」筛选
        </ContextMenuItem>
        <ContextMenuItem aria-label={`${pinned ? '取消固定标签' : '固定标签'} ${tag}`} onClick={() => onTogglePinTag(tag)}>
          {pinned ? <PinOffIcon /> : <PinIcon />}{pinned ? '取消固定标签' : '固定到常用标签'}
        </ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuItem aria-label={`重命名标签 ${tag}`} onClick={() => onRenameTag(tag)}>
          <TextCursorInputIcon />重命名标签
        </ContextMenuItem>
        <ContextMenuItem
          aria-label={`移除当前连接标签 ${tag}`}
          onClick={() => onRemoveFromConnection(connection, tag)}
        >
          <TagsIcon />仅从当前连接移除
        </ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuItem variant="destructive" aria-label={`删除标签 ${tag}`} onClick={() => onDeleteTag(tag)}>
          <Trash2Icon />删除标签（所有连接）
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
}

function BatchTagButton({
  mode,
  selectedConnections,
  busy,
  onApply,
}: {
  mode: 'add' | 'remove';
  selectedConnections: Connection[];
  busy: boolean;
  onApply: (mode: 'add' | 'remove', tag: string) => Promise<void> | void;
}) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState('');
  const [error, setError] = useState('');
  const label = mode === 'add' ? '批量添加标签' : '批量移除标签';

  const candidateTags = useMemo(() => {
    const counts = new Map<string, number>();
    for (const item of selectedConnections) {
      for (const tag of item.tags) counts.set(tag, (counts.get(tag) ?? 0) + 1);
    }
    return [...counts.entries()]
      .filter(([name]) => (mode === 'remove' ? true : !selectedConnections.every((item) => item.tags.includes(name))))
      .sort((a, b) => b[1] - a[1])
      .slice(0, 8)
      .map(([name, count]) => ({ name, count }));
  }, [mode, selectedConnections]);

  const apply = async (raw: string) => {
    const tag = raw.trim();
    if (!tag) { setError('请输入标签名称'); return; }
    setError('');
    await onApply(mode, tag);
    setDraft('');
    setOpen(false);
  };

  return (
    <Popover open={open} onOpenChange={(next) => { setOpen(next); if (!next) { setDraft(''); setError(''); } }}>
      <PopoverTrigger
        render={(
          <Button type="button" size="xs" variant="outline" aria-label={label} disabled={busy}>
            {mode === 'add' ? <TagsIcon data-icon="inline-start" /> : <PinOffIcon data-icon="inline-start" />}{label}
          </Button>
        )}
      />
      <PopoverContent align="start" className="w-72 gap-2">
        <form className="flex items-center gap-1.5" onSubmit={(event) => { event.preventDefault(); void apply(draft); }}>
          <Input
            value={draft}
            aria-label={mode === 'add' ? '批量添加的标签名' : '批量移除的标签名'}
            placeholder={mode === 'add' ? '输入要添加的标签名' : '输入要移除的标签名'}
            aria-invalid={Boolean(error)}
            onChange={(event) => { setDraft(event.target.value); setError(''); }}
          />
          <Button type="submit" size="sm" disabled={busy}>应用</Button>
        </form>
        {error && <p className="text-xs text-destructive">{error}</p>}
        {candidateTags.length > 0 && (
          <div className="flex flex-wrap items-center gap-1 border-t pt-2">
            <span className="text-xs text-muted-foreground">{mode === 'add' ? '常用标签：' : '所选标签：'}</span>
            {candidateTags.map((item) => (
              <Button
                key={item.name}
                type="button"
                variant="outline"
                size="xs"
                disabled={busy}
                aria-label={`${label} ${item.name}`}
                onClick={() => void apply(item.name)}
              >
                {item.name}
              </Button>
            ))}
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}

type ConnectivityProbeState =
  | { status: 'testing' }
  | { status: 'ok'; latencyMs: number | null }
  | { status: 'fail'; error: string };

function ConnectivityBadge({ state }: { state: ConnectivityProbeState }) {
  if (state.status === 'testing') {
    return <Badge variant="secondary" className="gap-1" aria-label="连通性探测中"><Spinner className="size-3" />探测中</Badge>;
  }
  if (state.status === 'ok') {
    const latency = state.latencyMs !== null && Number.isFinite(state.latencyMs) ? `${Math.round(state.latencyMs)} ms` : '—';
    return (
      <Badge
        variant="outline"
        className="border-emerald-500/40 text-emerald-700 dark:text-emerald-400"
        title={`TCP 端口可达，延迟约 ${latency}`}
        aria-label={`可达 ${latency}`}
      >
        <span className="size-1.5 rounded-full bg-emerald-500" aria-hidden="true" />
        可达 · {latency}
      </Badge>
    );
  }
  return (
    <Badge variant="destructive" title={`不可达原因：${state.error}`} aria-label={`不可达：${state.error}`}>
      不可达
    </Badge>
  );
}

export default function ConnectionTable({
  filtered,
  totalCount,
  loading,
  filterKey,
  searchQuery,
  pinnedTags,
  availableTags,
  onOpen,
  onOpenMain,
  onDetach,
  onCopy,
  onEdit,
  onDelete,
  onFilterTag,
  onTogglePinTag,
  onSaveInline,
  onRenameTag,
  onDeleteTag,
  onBatchOpen,
  onBatchDelete,
  onBatchUpdateTags,
  onCreateConnection,
  onImportData,
}: ConnectionTableProps) {
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(12);
  const [sortField, setSortField] = useState<SortField | null>(null);
  const [sortDirection, setSortDirection] = useState<SortDirection>('asc');
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [tagEditingId, setTagEditingId] = useState<string | null>(null);
  const [colWidths, setColWidths] = useState<ColumnWidths>(loadColumnWidths);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [lastSelectedIndex, setLastSelectedIndex] = useState<number | null>(null);
  const [batchBusy, setBatchBusy] = useState(false);
  const [connectivity, setConnectivity] = useState<Record<string, ConnectivityProbeState>>({});
  const [batchTesting, setBatchTesting] = useState(false);

  // TCP 连通性探测：不发起 RDP 握手；结果以主机地址旁标签呈现，不弹通知。
  const probeConnectivity = async (connection: Connection) => {
    setConnectivity((current) => ({ ...current, [connection.id]: { status: 'testing' } }));
    let next: ConnectivityProbeState;
    try {
      const result = await desktopApi.testConnectivity(connection.host, connection.port);
      next = result.reachable
        ? { status: 'ok', latencyMs: result.latencyMs }
        : { status: 'fail', error: result.error ?? '未知原因' };
    } catch (error) {
      next = { status: 'fail', error: errorMessage(error) };
    }
    setConnectivity((current) => ({ ...current, [connection.id]: next }));
  };

  const runConnectivityTest = async (connection: Connection) => {
    if (connectivity[connection.id]?.status === 'testing') return;
    await probeConnectivity(connection);
  };

  // 批量测试连通性：限流并发探测所选连接，逐行更新标签，不发通知。
  const runBatchConnectivityTest = async () => {
    if (batchTesting || selectedConnections.length === 0) return;
    setBatchTesting(true);
    try {
      await mapWithConcurrency(selectedConnections, 8, (item) => probeConnectivity(item));
    } finally {
      setBatchTesting(false);
    }
  };

  useEffect(() => { setPage(1); }, [filterKey, pageSize]);
  useEffect(() => {
    try { localStorage.setItem(COLUMN_WIDTHS_KEY, JSON.stringify(colWidths)); } catch { /* 忽略存储不可用 */ }
  }, [colWidths]);

  // 清理已不在当前筛选结果中的选中项（如连接被删除或筛选变化），跨页选中同一筛选内保留。
  useEffect(() => {
    setSelectedIds((current) => {
      if (current.size === 0) return current;
      const valid = new Set(filtered.map((item) => item.id));
      const next = new Set([...current].filter((id) => valid.has(id)));
      return next.size === current.size ? current : next;
    });
  }, [filtered]);

  const totalMinWidth = useMemo(() => Object.values(colWidths).reduce((sum, value) => sum + value, 0) + SELECT_COLUMN_WIDTH, [colWidths]);

  const sorted = useMemo(() => {
    if (!sortField) return filtered;
    const factor = sortDirection === 'asc' ? 1 : -1;
    return [...filtered].sort((a, b) => {
      if (sortField === 'last_used_at') {
        return (a.last_used_at ?? '').localeCompare(b.last_used_at ?? '') * factor;
      }
      if (sortField === 'host') return a.host.localeCompare(b.host, 'en', { numeric: true }) * factor;
      return compareNames(a.name, b.name) * factor;
    });
  }, [filtered, sortDirection, sortField]);

  const pageCount = Math.max(1, Math.ceil(sorted.length / pageSize));
  const currentPage = Math.min(page, pageCount);
  const pageItems = sorted.slice((currentPage - 1) * pageSize, currentPage * pageSize);

  const selectedConnections = useMemo(() => sorted.filter((item) => selectedIds.has(item.id)), [sorted, selectedIds]);
  const pageSelectedCount = pageItems.filter((item) => selectedIds.has(item.id)).length;
  const allPageSelected = pageItems.length > 0 && pageSelectedCount === pageItems.length;
  const somePageSelected = pageSelectedCount > 0 && !allPageSelected;

  const toggleSelect = (id: string) => {
    setSelectedIds((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleRowSelectClick = (connection: Connection, pageIndex: number, event: React.MouseEvent) => {
    if (event.ctrlKey || event.metaKey) {
      toggleSelect(connection.id);
      setLastSelectedIndex(pageIndex);
    } else if (event.shiftKey && lastSelectedIndex !== null) {
      const start = Math.min(lastSelectedIndex, pageIndex);
      const end = Math.max(lastSelectedIndex, pageIndex);
      const rangeIds = pageItems.slice(start, end + 1).map((item) => item.id);
      setSelectedIds((current) => new Set([...current, ...rangeIds]));
    }
  };

  const toggleAllOnPage = (checked: boolean) => {
    setSelectedIds((current) => {
      const next = new Set(current);
      for (const item of pageItems) {
        if (checked) next.add(item.id);
        else next.delete(item.id);
      }
      return next;
    });
  };

  const runBatchTags = async (mode: 'add' | 'remove', tag: string) => {
    if (batchBusy) return;
    setBatchBusy(true);
    try {
      await onBatchUpdateTags(selectedConnections, mode, tag);
    } finally {
      setBatchBusy(false);
    }
  };

  const toggleSort = (field: SortField) => {
    if (sortField !== field) { setSortField(field); setSortDirection('asc'); return; }
    setSortDirection((current) => (current === 'asc' ? 'desc' : 'asc'));
  };

  const sortIcon = (field: SortField) => {
    if (sortField !== field) return <ArrowUpDownIcon data-icon="inline-end" />;
    return sortDirection === 'asc' ? <ArrowUpIcon data-icon="inline-end" /> : <ArrowDownIcon data-icon="inline-end" />;
  };

  const resizeHandle = (key: ColumnKey) => (
    <ColumnResizeHandle
      column={key}
      width={colWidths[key]}
      onResize={(width) => setColWidths((current) => (current[key] === width ? current : { ...current, [key]: width }))}
      onReset={() => setColWidths((current) => ({ ...current, [key]: DEFAULT_COLUMN_WIDTHS[key] }))}
    />
  );

  const startRename = (connection: Connection) => {
    setTagEditingId(null);
    setRenamingId(connection.id);
  };

  const startTagEdit = (connection: Connection) => {
    setRenamingId(null);
    setTagEditingId(connection.id);
  };

  const removeTagFromConnection = (connection: Connection, tag: string) => {
    void onSaveInline(connection.id, { tags: connection.tags.filter((item) => item !== tag) });
  };

  const pageWindow = useMemo(() => {
    const start = Math.max(1, Math.min(currentPage - 2, pageCount - 4));
    const end = Math.min(pageCount, start + 4);
    return Array.from({ length: end - start + 1 }, (_, index) => start + index);
  }, [currentPage, pageCount]);

  return (
    <Card className="mx-4 mt-3 mb-2.5 min-h-0 flex-1 gap-0 overflow-hidden py-0 max-[1050px]:mx-2.5">
      {selectedConnections.length > 0 && (
        <div className="flex shrink-0 flex-wrap items-center gap-2 border-b bg-muted/40 px-3 py-2" aria-label="批量操作栏">
          <span className="mr-1 text-xs font-medium tabular-nums">已选 {selectedConnections.length} 项</span>
          {batchBusy && <Spinner className="size-3.5 text-muted-foreground" aria-label="批量处理中" />}
          <Button
            type="button"
            size="xs"
            variant="outline"
            aria-label="批量连接"
            disabled={batchBusy}
            onClick={() => { onBatchOpen(selectedConnections); setSelectedIds(new Set()); }}
          >
            <MonitorIcon data-icon="inline-start" />批量连接
          </Button>
          <Button
            type="button"
            size="xs"
            variant="outline"
            aria-label="批量测试连通性"
            disabled={batchBusy || batchTesting}
            onClick={() => void runBatchConnectivityTest()}
          >
            {batchTesting ? <Spinner /> : <NetworkIcon data-icon="inline-start" />}
            {batchTesting ? '正在测试…' : '测试连通性'}
          </Button>
          <BatchTagButton mode="add" selectedConnections={selectedConnections} busy={batchBusy} onApply={runBatchTags} />
          <BatchTagButton mode="remove" selectedConnections={selectedConnections} busy={batchBusy} onApply={runBatchTags} />
          <Button
            type="button"
            size="xs"
            variant="destructive"
            aria-label="批量删除连接"
            disabled={batchBusy}
            onClick={() => onBatchDelete(selectedConnections)}
          >
            <Trash2Icon data-icon="inline-start" />批量删除
          </Button>
          <Button
            type="button"
            size="xs"
            variant="ghost"
            className="ml-auto"
            aria-label="取消多选"
            onClick={() => { setSelectedIds(new Set()); setLastSelectedIndex(null); }}
          >
            取消选择
          </Button>
        </div>
      )}
      <div className="min-h-0 flex-1 overflow-auto [&_[data-slot=table-container]]:overflow-visible">
        <Table className="table-fixed" style={{ minWidth: totalMinWidth }}>
          <colgroup>
            <col style={{ width: SELECT_COLUMN_WIDTH }} />
            <col style={{ width: colWidths.name }} />
            <col style={{ width: colWidths.host }} />
            <col style={{ width: colWidths.username }} />
            <col style={{ width: colWidths.tags }} />
            <col style={{ width: colWidths.last_used_at }} />
            <col style={{ width: colWidths.action }} />
          </colgroup>
          <TableHeader className="sticky top-0 z-10 bg-muted">
            <TableRow className="hover:bg-transparent">
              <TableHead className="px-2.5 text-center">
                <Checkbox
                  aria-label="全选当前页连接"
                  title="全选/取消当前页连接（按住 Ctrl 点击行可逐个多选，Shift 点击可范围多选）"
                  checked={allPageSelected}
                  indeterminate={somePageSelected}
                  onCheckedChange={(checked) => toggleAllOnPage(checked === true)}
                />
              </TableHead>
              <TableHead className="relative">
                <Button variant="ghost" size="sm" className="-ml-2" onClick={() => toggleSort('name')}>连接名称{sortIcon('name')}</Button>
                {resizeHandle('name')}
              </TableHead>
              <TableHead className="relative">
                <Button variant="ghost" size="sm" className="-ml-2" onClick={() => toggleSort('host')}>主机地址{sortIcon('host')}</Button>
                {resizeHandle('host')}
              </TableHead>
              <TableHead className="relative">登录账号{resizeHandle('username')}</TableHead>
              <TableHead className="relative">标签{resizeHandle('tags')}</TableHead>
              <TableHead className="relative">
                <Button variant="ghost" size="sm" className="-ml-2" onClick={() => toggleSort('last_used_at')}>最近使用{sortIcon('last_used_at')}</Button>
                {resizeHandle('last_used_at')}
              </TableHead>
              <TableHead className="sticky right-0 z-20 bg-muted shadow-[inset_1px_0_0_var(--border)]">操作{resizeHandle('action')}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {loading ? (
              Array.from({ length: 5 }, (_, rowIndex) => (
                <TableRow key={`skeleton-${rowIndex}`} className="hover:bg-transparent">
                  {Array.from({ length: COLUMN_COUNT }, (__, cellIndex) => (
                    <TableCell key={cellIndex}><Skeleton className="h-5 w-4/5" /></TableCell>
                  ))}
                </TableRow>
              ))
            ) : pageItems.length === 0 ? (
              <TableRow className="hover:bg-transparent">
                <TableCell colSpan={COLUMN_COUNT} className="whitespace-normal">
                  <Empty className="py-12">
                    <EmptyHeader>
                      <EmptyMedia variant="icon">{totalCount ? <SearchXIcon /> : <ServerIcon />}</EmptyMedia>
                      <EmptyTitle>{totalCount ? '没有匹配的连接' : '暂无 RDP 连接'}</EmptyTitle>
                      <EmptyDescription>{totalCount ? '请调整搜索或筛选条件。' : '添加第一台设备，或直接从 1Remote 导入已有配置。'}</EmptyDescription>
                    </EmptyHeader>
                    {!totalCount && (
                      <EmptyContent className="flex-row justify-center gap-2">
                        <Button size="sm" onClick={onCreateConnection}><PlusIcon data-icon="inline-start" />新建连接</Button>
                        <Button size="sm" variant="outline" onClick={onImportData}><DownloadIcon data-icon="inline-start" />导入与备份</Button>
                      </EmptyContent>
                    )}
                  </Empty>
                </TableCell>
              </TableRow>
            ) : (
              pageItems.map((connection, pageIndex) => {
                const isSelected = selectedIds.has(connection.id);
                return (
                <ContextMenu key={connection.id}>
                  <ContextMenuTrigger
                    render={(
                      <TableRow
                        className={cn('group/row cursor-pointer', isSelected && 'bg-muted/60 hover:bg-muted/60')}
                        data-selected={isSelected ? 'true' : undefined}
                        onClick={(event) => handleRowSelectClick(connection, pageIndex, event)}
                        onDoubleClick={() => onOpen(connection)}
                      />
                    )}
                  >
                    <TableCell
                      className="px-2.5"
                      onClick={(event) => event.stopPropagation()}
                      onDoubleClick={(event) => event.stopPropagation()}
                    >
                      <Checkbox
                        aria-label={`选择连接 ${connection.name}`}
                        checked={isSelected}
                        onCheckedChange={() => { toggleSelect(connection.id); setLastSelectedIndex(pageIndex); }}
                      />
                    </TableCell>
                    <TableCell
                      className="whitespace-normal"
                      onDoubleClick={(event) => { event.stopPropagation(); startRename(connection); }}
                    >
                      {renamingId === connection.id ? (
                        <InlineNameEditor
                          connection={connection}
                          onSave={(name) => onSaveInline(connection.id, { name })}
                          onClose={() => setRenamingId(null)}
                        />
                      ) : (
                        <div className="flex min-w-0 items-center gap-2">
                          <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground"><MonitorIcon className="size-4" /></span>
                          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                            <strong className="truncate text-sm font-medium text-foreground" title={connection.name}><Highlight text={connection.name} query={searchQuery} /></strong>
                            <span className="text-xs text-muted-foreground">RDP · {connection.dynamic_resolution ? '动态分辨率' : '固定分辨率'}</span>
                            {connection.description && (
                              <span className="truncate text-[11px] text-muted-foreground/80" title={connection.description}><Highlight text={connection.description} query={searchQuery} /></span>
                            )}
                          </div>
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-xs"
                            aria-label={`重命名 ${connection.name}`}
                            title="重命名（或双击名称）"
                            className="size-6 shrink-0 text-muted-foreground opacity-50 hover:opacity-100 focus-visible:opacity-100 group-hover/row:opacity-100"
                            onClick={(event) => { event.stopPropagation(); startRename(connection); }}
                          >
                            <PencilIcon />
                          </Button>
                        </div>
                      )}
                    </TableCell>
                    <TableCell>
                      <div className="flex min-w-0 flex-col items-start gap-1">
                        <div className="flex min-w-0 items-baseline font-mono text-xs" title={`${connection.host}:${connection.port}`}>
                          <span className="truncate text-foreground"><Highlight text={connection.host} query={searchQuery} /></span>
                          <span className="shrink-0 text-muted-foreground">:{connection.port}</span>
                        </div>
                        {connectivity[connection.id] && <ConnectivityBadge state={connectivity[connection.id]} />}
                      </div>
                    </TableCell>
                    <TableCell><span className="block truncate text-muted-foreground" title={connection.username}><Highlight text={connection.username} query={searchQuery} /></span></TableCell>
                    <TableCell
                      className="whitespace-normal"
                      onDoubleClick={(event) => { event.stopPropagation(); startTagEdit(connection); }}
                    >
                      {tagEditingId === connection.id ? (
                        <InlineTagEditor
                          connection={connection}
                          suggestions={availableTags}
                          onSave={(tags) => onSaveInline(connection.id, { tags })}
                          onClose={() => setTagEditingId(null)}
                        />
                      ) : (
                        <div className="flex min-w-0 items-center gap-1">
                          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1">
                            {connection.tags.length === 0 ? (
                              <span className="text-xs text-muted-foreground">—</span>
                            ) : (
                              <>
                                {connection.tags.slice(0, 3).map((tag) => (
                                  <ConnectionTagBadge
                                    key={tag}
                                    connection={connection}
                                    tag={tag}
                                    pinned={pinnedTags.includes(tag)}
                                    onFilterTag={onFilterTag}
                                    onTogglePinTag={onTogglePinTag}
                                    onRenameTag={onRenameTag}
                                    onDeleteTag={onDeleteTag}
                                    onRemoveFromConnection={removeTagFromConnection}
                                  />
                                ))}
                                {connection.tags.length > 3 && (
                                  <span className="text-xs text-muted-foreground" title={connection.tags.slice(3).join('、')}>+{connection.tags.length - 3}</span>
                                )}
                              </>
                            )}
                          </div>
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-xs"
                            aria-label={`编辑标签 ${connection.name}`}
                            title="添加或修改标签（也可双击标签列）"
                            className="size-6 shrink-0 text-muted-foreground hover:text-foreground"
                            onClick={(event) => { event.stopPropagation(); startTagEdit(connection); }}
                          >
                            <PlusIcon />
                          </Button>
                        </div>
                      )}
                    </TableCell>
                    <TableCell><span className="text-xs tabular-nums text-muted-foreground">{connection.last_used_at ? formatLastUsed(connection.last_used_at) : '尚未连接'}</span></TableCell>
                    <TableCell
                      className="sticky right-0 z-10 bg-card shadow-[inset_1px_0_0_var(--border)] group-hover/row:bg-muted"
                      onDoubleClick={(event) => event.stopPropagation()}
                    >
                      <Button size="sm" aria-label={`打开 ${connection.name}`} onClick={() => onOpen(connection)}>连接</Button>
                    </TableCell>
                  </ContextMenuTrigger>
                  <ContextMenuContent>
                    <ContextMenuGroup>
                      <ContextMenuItem onClick={() => onOpenMain(connection)}><MonitorIcon />在主窗口连接</ContextMenuItem>
                      <ContextMenuItem onClick={() => onDetach(connection)}><ExternalLinkIcon />独立窗口</ContextMenuItem>
                      <ContextMenuItem disabled={connectivity[connection.id]?.status === 'testing'} aria-label={`测试连通性 ${connection.name}`} onClick={() => void runConnectivityTest(connection)}>
                        <NetworkIcon />{connectivity[connection.id]?.status === 'testing' ? '正在探测…' : '测试连通性'}
                      </ContextMenuItem>
                    </ContextMenuGroup>
                    <ContextMenuSeparator />
                    <ContextMenuGroup>
                      <ContextMenuItem onClick={() => startRename(connection)}><TextCursorInputIcon />重命名</ContextMenuItem>
                      <ContextMenuItem onClick={() => startTagEdit(connection)}><TagsIcon />编辑标签</ContextMenuItem>
                      <ContextMenuItem onClick={() => onCopy(connection)}><CopyIcon />复制</ContextMenuItem>
                      <ContextMenuItem onClick={() => onEdit(connection)}><PencilIcon />编辑</ContextMenuItem>
                    </ContextMenuGroup>
                    <ContextMenuSeparator />
                    <ContextMenuGroup>
                      <ContextMenuSub>
                        <ContextMenuSubTrigger disabled={connection.tags.length === 0}><PinIcon />固定标签</ContextMenuSubTrigger>
                        <ContextMenuSubContent>
                          {connection.tags.map((item) => (
                            <ContextMenuCheckboxItem
                              key={item}
                              checked={pinnedTags.includes(item)}
                              onCheckedChange={() => onTogglePinTag(item)}
                            >
                              {item}
                            </ContextMenuCheckboxItem>
                          ))}
                        </ContextMenuSubContent>
                      </ContextMenuSub>
                    </ContextMenuGroup>
                    <ContextMenuSeparator />
                    <ContextMenuGroup>
                      <ContextMenuItem variant="destructive" onClick={() => onDelete(connection)}><Trash2Icon />删除</ContextMenuItem>
                    </ContextMenuGroup>
                  </ContextMenuContent>
                </ContextMenu>
                );
              })
            )}
          </TableBody>
        </Table>
      </div>

      <CardFooter className="justify-between gap-3 px-3 py-2.5">
        <div className="flex items-center gap-3 text-xs text-muted-foreground">
          <span>共 {filtered.length} 条</span>
          <Select
            items={PAGE_SIZE_ITEMS}
            value={String(pageSize)}
            onValueChange={(value) => { if (value) setPageSize(Number(value)); }}
          >
            <SelectTrigger size="sm" aria-label="每页显示条数">
              <SelectValue />
            </SelectTrigger>
            <SelectContent alignItemWithTrigger={false}>
              <SelectGroup>
                {PAGE_SIZE_ITEMS.map((item) => <SelectItem key={item.value} value={item.value}>{item.label}</SelectItem>)}
              </SelectGroup>
            </SelectContent>
          </Select>
        </div>
        <Pagination aria-label="连接列表分页" className="mx-0 w-auto justify-end">
          <PaginationContent>
            <PaginationItem>
              <PaginationPrevious
                text="上一页"
                aria-label="上一页"
                size="sm"
                href="#"
                aria-disabled={currentPage <= 1}
                className={cn(currentPage <= 1 && 'pointer-events-none opacity-50')}
                onClick={(event) => { event.preventDefault(); if (currentPage > 1) setPage((value) => Math.max(1, value - 1)); }}
              />
            </PaginationItem>
            {pageWindow.map((pageNumber) => (
              <PaginationItem key={pageNumber}>
                <PaginationLink
                  size="icon-sm"
                  href="#"
                  isActive={pageNumber === currentPage}
                  aria-label={`第 ${pageNumber} 页`}
                  onClick={(event) => { event.preventDefault(); setPage(pageNumber); }}
                >
                  {pageNumber}
                </PaginationLink>
              </PaginationItem>
            ))}
            {pageWindow.length > 0 && pageWindow[pageWindow.length - 1] < pageCount && (
              <PaginationItem><PaginationEllipsis /></PaginationItem>
            )}
            <PaginationItem>
              <PaginationNext
                text="下一页"
                aria-label="下一页"
                size="sm"
                href="#"
                aria-disabled={currentPage >= pageCount}
                className={cn(currentPage >= pageCount && 'pointer-events-none opacity-50')}
                onClick={(event) => { event.preventDefault(); if (currentPage < pageCount) setPage((value) => Math.min(pageCount, value + 1)); }}
              />
            </PaginationItem>
          </PaginationContent>
        </Pagination>
      </CardFooter>
    </Card>
  );
}

function formatLastUsed(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '时间未知';
  return date.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
}

// Sort order that matches how Chinese users scan a list: numbers first, then Latin names
// (case-insensitive), then Chinese names by pinyin. Plain `localeCompare('zh-CN')` interleaves
// Han characters before Latin letters in Chromium, which reads as random ordering.
function compareNames(left: string, right: string): number {
  const rank = (value: string) => (/^\d/.test(value) ? 0 : /^[a-z]/i.test(value) ? 1 : 2);
  const difference = rank(left) - rank(right);
  if (difference !== 0) return difference;
  return left.localeCompare(right, 'zh-CN', { numeric: true });
}
