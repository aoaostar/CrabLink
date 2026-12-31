import { openUrl } from '@tauri-apps/plugin-opener';
import { ExternalLinkIcon, MonitorIcon } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Separator } from '@/components/ui/separator';
import { desktopApi, errorMessage } from '@/api';
import { notify } from '@/lib/notify';

export const GITHUB_REPO_URL = 'https://github.com/aoaostar/CrabLink';
export const GITHUB_RELEASES_URL = `${GITHUB_REPO_URL}/releases`;

async function openExternalUrl(url: string): Promise<void> {
  try {
    await openUrl(url);
  } catch (error) {
    notify.error(`无法打开链接：${errorMessage(error)}`);
  }
}

interface AboutDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export default function AboutDialog({ open, onOpenChange }: AboutDialogProps) {
  const [version, setVersion] = useState('0.1.0');

  useEffect(() => {
    if (!open) return;
    let disposed = false;
    desktopApi.getAppVersion()
      .then((value) => { if (!disposed && value) setVersion(value); })
      .catch(() => undefined);
    return () => { disposed = true; };
  }, [open]);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md" data-slot="about-dialog">
        <DialogHeader>
          <DialogTitle>关于 CrabLink</DialogTitle>
          <DialogDescription>轻量、专注的 RDP 远程桌面客户端</DialogDescription>
        </DialogHeader>
        <div className="flex items-center gap-4 py-2">
          <div className="flex size-12 shrink-0 items-center justify-center rounded-xl bg-primary text-primary-foreground">
            <MonitorIcon className="size-6" />
          </div>
          <div className="flex min-w-0 flex-col gap-1.5">
            <div className="flex items-center gap-2">
              <strong className="text-base font-semibold">CrabLink</strong>
              <Badge variant="secondary" aria-label={`当前版本 ${version}`}>v{version}</Badge>
            </div>
            <span className="text-xs text-muted-foreground">基于 Tauri 2 · Rust · IronRDP · React</span>
          </div>
        </div>
        <Separator />
        <div className="flex flex-col gap-2 text-xs text-muted-foreground">
          <p>支持多标签远程会话、动态分辨率、剪贴板与 1Remote 数据导入。更新版本通过 GitHub Releases 发布。</p>
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="outline" size="sm" onClick={() => void openExternalUrl(GITHUB_REPO_URL)}>
              GitHub 仓库<ExternalLinkIcon data-icon="inline-end" />
            </Button>
            <Button variant="outline" size="sm" onClick={() => void openExternalUrl(GITHUB_RELEASES_URL)}>
              全部发行版<ExternalLinkIcon data-icon="inline-end" />
            </Button>
          </div>
          <span className="pt-1">MIT License · Copyright © aoaostar</span>
        </div>
        <DialogFooter>
          <Button onClick={() => onOpenChange(false)}>关闭</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
