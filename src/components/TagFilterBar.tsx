import { CheckIcon, PinIcon, PinOffIcon, PlusIcon, SearchIcon, TextCursorInputIcon, Trash2Icon, XIcon } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Button } from '@/components/ui/button';
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuTrigger } from '@/components/ui/context-menu';
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { validateSingleTag } from '@/lib/tagBatch';

export interface TagSummary {
  name: string;
  count: number;
}

interface TagFilterBarProps {
  pinnedTags: string[];
  tagsSummary: TagSummary[];
  selectedTags: string[];
  onToggleTagFilter: (tag: string) => void;
  onTogglePinTag: (tag: string) => void;
  onReorderPinned: (sourceTag: string, targetTag: string) => void;
  onClearTagFilter: () => void;
  onAddPinnedTag?: (tag: string) => void;
  onRenameTag?: (tag: string) => void;
  onDeleteTag?: (tag: string) => void;
}

/** 主工具栏下方独立的紧凑固定标签行：单选筛选，右键菜单管理单个标签，支持拖拽排序与「+」新增。 */
export default function TagFilterBar({
  pinnedTags,
  tagsSummary,
  selectedTags,
  onToggleTagFilter,
  onTogglePinTag,
  onReorderPinned,
  onClearTagFilter,
  onAddPinnedTag,
  onRenameTag,
  onDeleteTag,
}: TagFilterBarProps) {
  const [query, setQuery] = useState('');
  const [pickerOpen, setPickerOpen] = useState(false);
  const [addOpen, setAddOpen] = useState(false);
  const [newTagDraft, setNewTagDraft] = useState('');
  const [addError, setAddError] = useState('');
  const countMap = useMemo(() => new Map(tagsSummary.map((item) => [item.name, item.count])), [tagsSummary]);
  const filteredTags = useMemo(() => {
    const q = query.trim().toLowerCase();
    return tagsSummary.filter((item) => !q || item.name.toLowerCase().includes(q));
  }, [query, tagsSummary]);

  const trimmedNewTag = newTagDraft.trim();
  const unpinnedCandidates = useMemo(() => {
    const q = trimmedNewTag.toLowerCase();
    return tagsSummary.filter((item) => !pinnedTags.includes(item.name) && (!q || item.name.toLowerCase().includes(q)));
  }, [pinnedTags, tagsSummary, trimmedNewTag]);

  const submitNewPinnedTag = (raw: string) => {
    const value = raw.trim();
    const error = validateSingleTag(value);
    if (error) { setAddError(error); return; }
    if (pinnedTags.includes(value)) {
      setAddError('该标签已在常用标签中');
      return;
    }
    (onAddPinnedTag ?? onTogglePinTag)(value);
    setNewTagDraft('');
    setAddError('');
    setAddOpen(false);
  };

  return (
    <div className="flex min-h-10 shrink-0 items-center gap-2 border-b bg-muted/20 px-4 py-1 whitespace-nowrap max-[1050px]:px-2.5" aria-label="固定标签快捷筛选">
      <span className="shrink-0 text-xs font-medium text-muted-foreground">常用标签</span>
      <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto [&::-webkit-scrollbar]:hidden">
        {pinnedTags.map((tag) => {
          const active = selectedTags.includes(tag);
          return (
            <ContextMenu key={tag}>
              <ContextMenuTrigger
                render={(
                  <Button
                    type="button"
                    size="xs"
                    variant={active ? 'default' : 'outline'}
                    className="max-w-40 shrink-0 gap-1 px-2"
                    aria-pressed={active}
                    aria-label={`筛选固定标签 ${tag}`}
                    title={`${active ? '点击取消筛选' : '点击筛选'}「${tag}」（单选筛选）\n右键重命名/删除/取消固定；拖拽可调整顺序`}
                    onClick={() => onToggleTagFilter(tag)}
                    draggable
                    onDragStart={(event) => { event.dataTransfer.effectAllowed = 'move'; event.dataTransfer.setData('text/plain', tag); }}
                    onDragOver={(event) => { event.preventDefault(); event.dataTransfer.dropEffect = 'move'; }}
                    onDrop={(event) => {
                      event.preventDefault();
                      const source = event.dataTransfer.getData('text/plain');
                      if (source) onReorderPinned(source, tag);
                    }}
                  >
                    <span className="truncate">{tag}</span>
                    <span className="tabular-nums opacity-65">{countMap.get(tag) ?? 0}</span>
                  </Button>
                )}
              />
              <ContextMenuContent>
                <ContextMenuItem aria-label={`取消固定标签 ${tag}`} onClick={() => onTogglePinTag(tag)}>
                  <PinOffIcon />取消固定
                </ContextMenuItem>
                <ContextMenuItem aria-label={`重命名标签 ${tag}`} onClick={() => onRenameTag?.(tag)}>
                  <TextCursorInputIcon />重命名标签
                </ContextMenuItem>
                <ContextMenuSeparator />
                <ContextMenuItem variant="destructive" aria-label={`删除标签 ${tag}`} onClick={() => onDeleteTag?.(tag)}>
                  <Trash2Icon />删除标签
                </ContextMenuItem>
              </ContextMenuContent>
            </ContextMenu>
          );
        })}

        <Popover
          open={addOpen}
          onOpenChange={(open) => {
            setAddOpen(open);
            if (!open) { setNewTagDraft(''); setAddError(''); }
          }}
        >
          <PopoverTrigger
            render={(
              <Button type="button" variant="outline" size="icon-xs" className="shrink-0" aria-label="新增常用标签" title="新增标签或固定已有标签到常用标签">
                <PlusIcon />
              </Button>
            )}
          />
          <PopoverContent align="start" className="w-72 gap-2">
            <form
              className="flex items-center gap-1.5"
              onSubmit={(event) => { event.preventDefault(); submitNewPinnedTag(newTagDraft); }}
            >
              <InputGroup>
                <InputGroupInput
                  value={newTagDraft}
                  onChange={(event) => { setNewTagDraft(event.target.value); setAddError(''); }}
                  placeholder="输入标签名，回车新增并固定"
                  aria-label="新常用标签名称"
                  aria-invalid={Boolean(addError)}
                  autoFocus
                />
              </InputGroup>
              <Button type="submit" size="sm" disabled={!trimmedNewTag} aria-label="确认新增常用标签">新增</Button>
            </form>
            {addError && <p className="text-xs text-destructive">{addError}</p>}
            {trimmedNewTag && !addError && !pinnedTags.includes(trimmedNewTag) && !tagsSummary.some((item) => item.name === trimmedNewTag) && (
              <p className="text-xs text-muted-foreground">将新增标签「{trimmedNewTag}」并固定（当前暂无连接使用，数量为 0）。</p>
            )}
            {unpinnedCandidates.length > 0 && (
              <div className="flex flex-col gap-0.5 border-t pt-2">
                <span className="px-1 text-xs text-muted-foreground">选择已有标签固定：</span>
                <div className="flex max-h-44 flex-col gap-0.5 overflow-y-auto">
                  {unpinnedCandidates.map((item) => (
                    <Button
                      key={item.name}
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="justify-between font-normal"
                      aria-label={`新增固定标签 ${item.name}`}
                      onClick={() => { (onAddPinnedTag ?? onTogglePinTag)(item.name); setAddOpen(false); setNewTagDraft(''); }}
                    >
                      <span className="truncate">{item.name}</span>
                      <span className="text-xs text-muted-foreground">{item.count}</span>
                    </Button>
                  ))}
                </div>
              </div>
            )}
          </PopoverContent>
        </Popover>

        <Popover open={pickerOpen} onOpenChange={(open) => { setPickerOpen(open); if (!open) setQuery(''); }}>
          <PopoverTrigger
            render={(
              <Button type="button" variant="outline" size="xs" className="shrink-0" aria-label="管理固定标签" title="固定或管理常用标签">
                <PinIcon data-icon="inline-start" />固定
              </Button>
            )}
          />
          <PopoverContent align="start" className="w-80 gap-2">
            <InputGroup>
              <InputGroupAddon align="inline-start"><SearchIcon /></InputGroupAddon>
              <InputGroupInput value={query} onChange={(event) => setQuery(event.target.value)} placeholder="搜索标签…" aria-label="搜索可固定的标签" />
            </InputGroup>
            <div className="flex max-h-64 flex-col gap-0.5 overflow-y-auto">
              {filteredTags.length === 0 ? (
                <p className="px-2 py-4 text-center text-xs text-muted-foreground">{tagsSummary.length ? '没有匹配的标签' : '暂无标签，可点击左侧 + 新增'}</p>
              ) : filteredTags.map((item) => {
                const pinned = pinnedTags.includes(item.name);
                const selected = selectedTags.includes(item.name);
                return (
                  <div key={item.name} className="flex items-center justify-between gap-2 rounded-md hover:bg-muted/50">
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="min-w-0 flex-1 justify-start font-normal"
                      aria-pressed={selected}
                      onClick={() => { onToggleTagFilter(item.name); setPickerOpen(false); }}
                    >
                      <CheckIcon className={selected ? 'text-foreground' : 'opacity-0'} />
                      <span className="truncate">{item.name}</span>
                      <span className="ml-auto text-xs text-muted-foreground">{item.count}</span>
                    </Button>
                    <Button
                      type="button"
                      variant={pinned ? 'secondary' : 'outline'}
                      size="xs"
                      aria-label={`${pinned ? '取消固定' : '固定'}标签 ${item.name}`}
                      onClick={() => onTogglePinTag(item.name)}
                    >
                      {pinned ? '已固定' : '固定'}
                    </Button>
                  </div>
                );
              })}
            </div>
          </PopoverContent>
        </Popover>
      </div>

      {selectedTags.length > 0 && (
        <Button type="button" variant="ghost" size="xs" className="shrink-0 text-muted-foreground" aria-label="清除标签筛选" title="清除全部标签筛选" onClick={onClearTagFilter}>
          清除筛选<XIcon />
        </Button>
      )}
    </div>
  );
}
