import { DownloadIcon, RefreshCwIcon } from 'lucide-react';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Spinner } from '@/components/ui/spinner';
import { formatBytes } from '@/lib/appEvents';
import type { UpdateInfo, UpdateProgress } from '@/api';

export type UpdatePhase = 'idle' | 'checking' | 'latest' | 'available' | 'installing' | 'error';

interface UpdateDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  phase: UpdatePhase;
  info: UpdateInfo | null;
  currentVersion: string;
  error: string;
  progress: Pick<UpdateProgress, 'downloaded' | 'contentLength'> | null;
  onRecheck: () => void;
  onInstall: () => void;
}

export default function UpdateDialog({
  open,
  onOpenChange,
  phase,
  info,
  currentVersion,
  error,
  progress,
  onRecheck,
  onInstall,
}: UpdateDialogProps) {
  const busy = phase === 'checking' || phase === 'installing';
  const percent = progress && progress.contentLength
    ? Math.min(100, Math.round((progress.downloaded / progress.contentLength) * 100))
    : null;

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!busy) onOpenChange(next); }}>
      <DialogContent className="sm:max-w-md" data-slot="update-dialog">
        <DialogHeader>
          <DialogTitle>检查更新</DialogTitle>
          <DialogDescription>从 GitHub Releases 获取最新版本（aoaostar/CrabLink）</DialogDescription>
        </DialogHeader>

        <div className="flex flex-col gap-3">
          <div className="flex items-center justify-between text-sm">
            <span className="text-muted-foreground">当前版本</span>
            <Badge variant="secondary">v{info?.currentVersion || currentVersion || '0.1.0'}</Badge>
          </div>

          {phase === 'checking' && (
            <div className="flex items-center gap-2 rounded-lg border p-3 text-sm text-muted-foreground">
              <Spinner className="size-4" />正在检查 GitHub Release 最新版本…
            </div>
          )}

          {phase === 'latest' && (
            <Alert>
              <AlertTitle>当前已是最新版本</AlertTitle>
              <AlertDescription>已连接 GitHub Releases，当前安装的版本为最新发行版。</AlertDescription>
            </Alert>
          )}

          {phase === 'available' && info && (
            <div className="flex flex-col gap-2">
              <Alert>
                <AlertTitle>发现新版本 v{info.version}</AlertTitle>
                <AlertDescription>新版本将从 GitHub Release 自动下载，安装完成后应用会自动重启。</AlertDescription>
              </Alert>
              {info.body ? (
                <div className="max-h-44 overflow-y-auto rounded-lg border bg-muted/30 p-3 text-xs whitespace-pre-wrap text-muted-foreground" aria-label="版本更新说明">
                  {info.body}
                </div>
              ) : null}
            </div>
          )}

          {phase === 'installing' && (
            <div className="flex flex-col gap-2 rounded-lg border p-3">
              <div className="flex items-center justify-between text-sm">
                <span className="flex items-center gap-2"><Spinner className="size-4" />正在下载并安装 v{info?.version}…</span>
                {percent !== null ? <span className="tabular-nums text-muted-foreground">{percent}%</span> : null}
              </div>
              <div
                className="h-2 w-full overflow-hidden rounded-full bg-muted"
                role="progressbar"
                aria-label="更新下载进度"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={percent ?? undefined}
              >
                <div className="h-full bg-primary transition-all" style={{ width: percent !== null ? `${percent}%` : '40%' }} />
              </div>
              {progress ? (
                <span className="text-xs text-muted-foreground tabular-nums">
                  已下载 {formatBytes(progress.downloaded)}{progress.contentLength ? ` / ${formatBytes(progress.contentLength)}` : ''}
                </span>
              ) : null}
              <span className="text-xs text-muted-foreground">安装完成后应用将自动重启，请勿手动关闭窗口。</span>
            </div>
          )}

          {phase === 'error' && (
            <Alert variant="destructive">
              <AlertTitle>无法完成更新</AlertTitle>
              <AlertDescription>{error || '检查更新失败，请稍后重试或前往 GitHub Releases 下载。'}</AlertDescription>
            </Alert>
          )}
        </div>

        <DialogFooter>
          {phase !== 'installing' && (
            <Button variant="outline" onClick={() => onOpenChange(false)}>关闭</Button>
          )}
          {phase === 'available' ? (
            <>
              <Button variant="ghost" onClick={onRecheck} disabled={busy}>重新检查</Button>
              <Button onClick={onInstall} disabled={busy}><DownloadIcon data-icon="inline-start" />立即更新</Button>
            </>
          ) : (
            <Button onClick={onRecheck} disabled={busy}>
              {busy ? <Spinner className="size-4" data-icon="inline-start" /> : <RefreshCwIcon data-icon="inline-start" />}
              {phase === 'checking' ? '正在检查…' : '重新检查'}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
