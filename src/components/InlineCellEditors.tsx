import { CheckIcon, PlusIcon, XIcon } from 'lucide-react';
import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Spinner } from '@/components/ui/spinner';
import { mergeTagDraft, validateConnectionName } from '@/lib/settings';
import type { Connection } from '../api';

interface InlineNameEditorProps {
  connection: Connection;
  onSave: (name: string) => Promise<boolean>;
  onClose: () => void;
}

export function InlineNameEditor({ connection, onSave, onClose }: InlineNameEditorProps) {
  const [draft, setDraft] = useState(connection.name);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const doneRef = useRef(false);
  const savingRef = useRef(false);

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  const close = () => {
    doneRef.current = true;
    onClose();
  };

  const commit = async (fromBlur: boolean) => {
    if (doneRef.current || savingRef.current) return;
    const trimmed = draft.trim();
    if (trimmed === connection.name) { close(); return; }
    const validationError = validateConnectionName(trimmed);
    if (validationError) {
      if (fromBlur) { close(); return; }
      setError(validationError);
      inputRef.current?.focus();
      return;
    }
    doneRef.current = true;
    savingRef.current = true;
    setSaving(true);
    const ok = await onSave(trimmed);
    if (ok) { onClose(); return; }
    doneRef.current = false;
    savingRef.current = false;
    setSaving(false);
    setError('保存失败，请重试');
  };

  return (
    <div
      className="flex flex-col gap-1 whitespace-normal"
      onClick={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
    >
      <div className="flex items-center gap-1">
        <Input
          ref={inputRef}
          value={draft}
          aria-label={`重命名 ${connection.name}`}
          aria-invalid={Boolean(error)}
          disabled={saving}
          className="h-7 flex-1 text-sm"
          onChange={(event) => { setDraft(event.target.value); setError(''); }}
          onKeyDown={(event) => {
            event.stopPropagation();
            if (event.key === 'Enter') { event.preventDefault(); void commit(false); }
            else if (event.key === 'Escape') { event.preventDefault(); close(); }
          }}
          onBlur={() => { void commit(true); }}
        />
        {saving && <Spinner className="size-4 shrink-0" aria-label="正在保存名称" />}
      </div>
      {error && <span className="text-xs text-destructive">{error}</span>}
    </div>
  );
}

interface InlineTagEditorProps {
  connection: Connection;
  suggestions: string[];
  onSave: (tags: string[]) => Promise<boolean>;
  onClose: () => void;
}

export function InlineTagEditor({ connection, suggestions, onSave, onClose }: InlineTagEditorProps) {
  const [draft, setDraft] = useState('');
  const [error, setError] = useState('');
  const [pendingCount, setPendingCount] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const tagsRef = useRef(connection.tags);
  tagsRef.current = connection.tags;

  useEffect(() => { inputRef.current?.focus(); }, []);

  const persist = async (nextTags: string[]) => {
    setPendingCount((count) => count + 1);
    await onSave(nextTags);
    setPendingCount((count) => Math.max(0, count - 1));
  };

  const applyDraft = async (text: string, clearInput = true) => {
    if (!text.trim()) { if (clearInput) setDraft(''); return; }
    const merged = mergeTagDraft(tagsRef.current, text);
    if (merged.error) { setError(merged.error); return; }
    setError('');
    if (clearInput) setDraft('');
    if (merged.tags.join('\u0000') === tagsRef.current.join('\u0000')) return;
    await persist(merged.tags);
  };

  const removeTag = (tag: string) => {
    setError('');
    void persist(tagsRef.current.filter((item) => item !== tag));
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    event.stopPropagation();
    if (event.key === 'Enter') {
      event.preventDefault();
      if (draft.trim()) void applyDraft(draft);
      else onClose();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      onClose();
    } else if (event.key === 'Backspace' && draft === '' && tagsRef.current.length > 0) {
      event.preventDefault();
      removeTag(tagsRef.current[tagsRef.current.length - 1]);
    }
  };

  const candidates = suggestions
    .filter((tag) => !tagsRef.current.includes(tag) && (!draft.trim() || tag.toLowerCase().includes(draft.trim().toLowerCase())))
    .slice(0, 8);

  return (
    <div
      className="flex min-w-0 flex-col gap-1.5 whitespace-normal rounded-md bg-muted/40 p-1.5 ring-1 ring-border"
      onClick={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => event.stopPropagation()}
      onBlur={(event) => {
        if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
        const text = draft;
        onClose();
        if (text.trim()) void applyDraft(text, false);
      }}
    >
      <div className="flex flex-wrap items-center gap-1">
        {tagsRef.current.map((tag) => (
          <Badge key={tag} variant="secondary" className="max-w-full">
            <span className="truncate">{tag}</span>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label={`移除标签 ${tag}`}
              title={`移除标签 ${tag}`}
              className="-mr-1.5 size-4 rounded-full"
              onClick={() => removeTag(tag)}
            >
              <XIcon />
            </Button>
          </Badge>
        ))}
        {pendingCount > 0 && <Spinner className="size-3.5 text-muted-foreground" aria-label="正在保存标签" />}
      </div>
      <div className="flex items-center gap-1">
        <Input
          ref={inputRef}
          value={draft}
          aria-label={`修改标签 ${connection.name}`}
          placeholder="回车或逗号添加标签"
          aria-invalid={Boolean(error)}
          className="h-7 flex-1 bg-background text-xs"
          onChange={(event) => {
            const value = event.target.value;
            setError('');
            if (/[,，]/.test(value)) {
              const parts = value.split(/[,，]/);
              const completed = parts.slice(0, -1).join(',');
              setDraft(parts[parts.length - 1]);
              void applyDraft(completed, false);
            } else {
              setDraft(value);
            }
          }}
          onKeyDown={handleKeyDown}
        />
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label="完成标签编辑"
          title="完成"
          onClick={() => {
            const text = draft;
            onClose();
            if (text.trim()) void applyDraft(text, false);
          }}
        >
          <CheckIcon />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label="关闭标签编辑"
          title="关闭"
          onClick={onClose}
        >
          <XIcon />
        </Button>
      </div>
      {error && <span className="text-xs text-destructive">{error}</span>}
      {candidates.length > 0 && (
        <div className="flex flex-wrap items-center gap-1 border-t border-border/60 pt-1">
          <span className="text-[11px] text-muted-foreground">常用：</span>
          {candidates.map((tag) => (
            <Button
              key={tag}
              type="button"
              variant="outline"
              size="xs"
              aria-label={`添加已有标签 ${tag}`}
              onClick={() => void applyDraft(tag)}
            >
              <PlusIcon data-icon="inline-start" />{tag}
            </Button>
          ))}
        </div>
      )}
    </div>
  );
}
