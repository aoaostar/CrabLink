import { useState } from 'react';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Field, FieldContent, FieldDescription, FieldGroup, FieldLabel, FieldLegend, FieldSet } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Spinner } from '@/components/ui/spinner';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { desktopApi, errorMessage, type OneRemoteImportResult, type OneRemotePreview } from '@/api';
import { notify } from '@/lib/notify';

interface ImportDataDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onImported?: () => void;
}

export default function ImportDataDialog({ open, onOpenChange, onImported }: ImportDataDialogProps) {
  const [oneRemotePath, setOneRemotePath] = useState('');
  const [defaultPathHint, setDefaultPathHint] = useState('留空自动检测默认路径（%APPDATA%\\1Remote\\1Remote.db）');
  const [preview, setPreview] = useState<OneRemotePreview | null>(null);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [importing, setImporting] = useState(false);
  const [importError, setImportError] = useState('');
  const [importResult, setImportResult] = useState<OneRemoteImportResult | null>(null);

  const busy = loadingPreview || importing;

  const applyPreview = (next: OneRemotePreview, keepResult: boolean) => {
    setPreview(next);
    setOneRemotePath(next.path);
    setDefaultPathHint(next.defaultPath);
    setSelectedIds(next.items.filter((item) => !item.invalidReason).map((item) => item.sourceId));
    if (!keepResult) setImportResult(null);
  };

  const loadPreview = async (overridePath?: string) => {
    setLoadingPreview(true);
    setImportError('');
    try {
      const pathToLoad = overridePath !== undefined ? overridePath : oneRemotePath;
      const next = await desktopApi.previewOneRemote(pathToLoad);
      applyPreview(next, false);
    } catch (error) {
      setImportError(errorMessage(error));
      setPreview(null);
      setSelectedIds([]);
      setImportResult(null);
    } finally {
      setLoadingPreview(false);
    }
  };

  const chooseFile = async () => {
    setImportError('');
    try {
      const picked = await desktopApi.pickOneRemoteDb();
      if (picked) await loadPreview(picked);
    } catch (error) {
      setImportError(errorMessage(error));
    }
  };

  const toggleAll = (checked: boolean) => {
    if (!preview) return;
    setSelectedIds(checked ? preview.items.filter((item) => !item.invalidReason).map((item) => item.sourceId) : []);
  };

  const toggleOne = (sourceId: string, checked: boolean) => {
    setSelectedIds((current) => {
      if (checked) return current.includes(sourceId) ? current : [...current, sourceId];
      return current.filter((id) => id !== sourceId);
    });
  };

  const runImport = async () => {
    if (!preview || selectedIds.length === 0) return;
    setImporting(true);
    setImportError('');
    try {
      const result = await desktopApi.importOneRemote(preview.path, selectedIds);
      setImportResult(result);
      onImported?.();

      if (result.failed.length === 0 && result.passwordFailed.length === 0) {
        notify.success(`已从 1Remote 导入 ${result.imported} 条 RDP 连接`);
      } else {
        notify.warning(`已导入 ${result.imported} 条，另有 ${result.failed.length + result.passwordFailed.length} 项需查看明细`);
      }

      // Refresh preview conflicts without clearing the result banner; clear selection to avoid accidental re-import.
      try {
        const refreshed = await desktopApi.previewOneRemote(preview.path);
        setPreview(refreshed);
      } catch {
        // Preview refresh is best-effort after import.
      }
      setSelectedIds([]);
    } catch (error) {
      setImportError(errorMessage(error));
    } finally {
      setImporting(false);
    }
  };

  const selectableItems = preview ? preview.items.filter((item) => !item.invalidReason) : [];
  const selectedCount = selectedIds.length;
  const allSelected = selectableItems.length > 0 && selectableItems.every((item) => selectedIds.includes(item.sourceId));
  const someSelected = selectedCount > 0 && !allSelected;
  const conflictCount = preview ? preview.items.filter((item) => item.nameConflict && !item.invalidReason).length : 0;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className={preview ? 'max-h-[85vh] overflow-y-auto sm:max-w-3xl' : 'max-h-[85vh] overflow-y-auto sm:max-w-xl'}>
        <DialogHeader>
          <DialogTitle>数据导入</DialogTitle>
          <DialogDescription>从外部远程管理工具导入 RDP 连接与凭据到 CrabLink，导入后立即出现在连接列表中。</DialogDescription>
        </DialogHeader>
        <FieldGroup>
          <FieldSet>
            <FieldLegend>数据导入来源</FieldLegend>
            <Field>
              <FieldContent>
                <div className="flex flex-wrap items-center gap-2">
                  <FieldLabel htmlFor="one-remote-db-path">从 1Remote 导入</FieldLabel>
                  <Badge variant="secondary">仅 RDP</Badge>
                </div>
                <FieldDescription>
                  读取 1Remote 的 RDP 连接、账号、标签与备注，并在本地解密密码后加密写入 CrabLink 密码库；不会修改 1Remote 原文件。同名连接将自动追加序号（如「名称 (2)」）后全部导入。
                </FieldDescription>
                <div className="mt-2 flex flex-col gap-2 sm:flex-row sm:items-center">
                  <Input
                    id="one-remote-db-path"
                    aria-label="1Remote 数据库路径"
                    placeholder={defaultPathHint}
                    value={oneRemotePath}
                    onChange={(event) => setOneRemotePath(event.target.value)}
                    disabled={busy}
                  />
                  <Button type="button" variant="outline" className="shrink-0" onClick={() => void chooseFile()} disabled={busy}>
                    选择文件…
                  </Button>
                  <Button
                    type="button"
                    variant="secondary"
                    className="shrink-0"
                    onClick={() => void loadPreview()}
                    disabled={busy}
                  >
                    {loadingPreview && <Spinner />}
                    {preview ? '重新读取' : '读取预览'}
                  </Button>
                </div>
              </FieldContent>
            </Field>

            {importError && (
              <Alert variant="destructive" role="alert">
                <AlertTitle>1Remote 导入操作失败</AlertTitle>
                <AlertDescription>{importError}</AlertDescription>
              </Alert>
            )}

            {importResult && (
              <Alert variant="default" role="status">
                <AlertTitle>上次导入结果：成功新增 {importResult.imported} 条</AlertTitle>
                <AlertDescription>
                  <p>
                    同名冲突已自动重命名；跳过 {importResult.failed.length} 条，忽略 {importResult.ignoredNonRdp} 条非 RDP 记录。
                  </p>
                  {importResult.failed.length > 0 && (
                    <ul className="mt-1 list-disc pl-4">
                      {importResult.failed.map((item) => (
                        <li key={item.sourceId}>{item.name}：{item.reason}</li>
                      ))}
                    </ul>
                  )}
                  {importResult.passwordFailed.length > 0 && (
                    <ul className="mt-1 list-disc pl-4">
                      {importResult.passwordFailed.map((entry) => (
                        <li key={entry}>密码未导入 {entry}</li>
                      ))}
                    </ul>
                  )}
                </AlertDescription>
              </Alert>
            )}

            {preview && (
              <div className="flex flex-col gap-2 rounded-md border border-border p-3">
                <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
                  <span className="text-muted-foreground">
                    共 {preview.items.length} 条 RDP 记录（已选 {selectedCount} 条）
                    {preview.ignoredNonRdp > 0 ? `，已忽略 ${preview.ignoredNonRdp} 条非 RDP 记录` : ''}
                    {conflictCount > 0 ? `；${conflictCount} 条同名记录将自动重命名` : ''}
                  </span>
                  <Button type="button" variant="ghost" size="sm" onClick={() => { setPreview(null); setSelectedIds([]); }} disabled={busy}>
                    收起预览
                  </Button>
                </div>
                {preview.items.length === 0 ? (
                  <p className="py-4 text-center text-sm text-muted-foreground">未在该 1Remote 数据库中找到 RDP 记录。</p>
                ) : (
                  <div className="max-h-64 overflow-y-auto rounded-md border border-border">
                    <Table>
                      <TableHeader className="sticky top-0 z-10 bg-muted">
                        <TableRow className="hover:bg-transparent">
                          <TableHead className="w-10">
                            <Checkbox
                              aria-label="全选可导入连接"
                              checked={allSelected}
                              indeterminate={someSelected}
                              onCheckedChange={(checked) => toggleAll(checked)}
                              disabled={busy || selectableItems.length === 0}
                            />
                          </TableHead>
                          <TableHead>名称</TableHead>
                          <TableHead>地址</TableHead>
                          <TableHead>登录账号</TableHead>
                          <TableHead>状态</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {preview.items.map((item) => {
                          const disabled = Boolean(item.invalidReason) || busy;
                          return (
                            <TableRow key={item.sourceId}>
                              <TableCell>
                                <Checkbox
                                  aria-label={`选择导入 ${item.name || item.sourceId}`}
                                  checked={selectedIds.includes(item.sourceId)}
                                  onCheckedChange={(checked) => toggleOne(item.sourceId, checked)}
                                  disabled={disabled}
                                />
                              </TableCell>
                              <TableCell className="max-w-48 truncate font-medium" title={item.name}>{item.name || '(未命名)'}</TableCell>
                              <TableCell className="max-w-40 truncate text-muted-foreground" title={`${item.host}:${item.port}`}>{item.host}:{item.port}</TableCell>
                              <TableCell className="max-w-36 truncate text-muted-foreground" title={item.username}>{item.username || '—'}</TableCell>
                              <TableCell>
                                <div className="flex flex-wrap gap-1">
                                  {item.invalidReason ? (
                                    <Badge variant="destructive" title={item.invalidReason}>不可导入</Badge>
                                  ) : (
                                    item.nameConflict && <Badge variant="outline" title="同名记录将以追加序号的方式导入">同名将重命名</Badge>
                                  )}
                                  {!item.invalidReason && item.passwordWarning && (
                                    <Badge variant="secondary" title={item.passwordWarning}>密码需补填</Badge>
                                  )}
                                </div>
                              </TableCell>
                            </TableRow>
                          );
                        })}
                      </TableBody>
                    </Table>
                  </div>
                )}
                <div className="flex items-center justify-end gap-2 pt-1">
                  <Button
                    type="button"
                    onClick={() => void runImport()}
                    disabled={selectedCount === 0 || busy}
                  >
                    {importing && <Spinner />}
                    {importing ? '正在导入…' : `导入所选 (${selectedCount})`}
                  </Button>
                </div>
              </div>
            )}
          </FieldSet>
        </FieldGroup>
        <DialogFooter>
          <Button type="button" onClick={() => onOpenChange(false)}>关闭</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
