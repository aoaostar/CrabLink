import { useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Field, FieldContent, FieldDescription, FieldGroup, FieldLabel, FieldLegend, FieldSet } from '@/components/ui/field';
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { DEFAULT_UPDATE_AUTO_CHECK_CONFIG, desktopApi, errorMessage, type UpdateAutoCheckConfig } from '@/api';
import { notify } from '@/lib/notify';
import type { CloseWindowAction, DesktopSettings } from '@/lib/settings';

const CLOSE_ACTION_ITEMS = [
  { label: '每次询问', value: 'ask' },
  { label: '最小化到系统托盘', value: 'tray' },
  { label: '直接退出程序', value: 'exit' },
];

const UPDATE_INTERVAL_ITEMS = [
  { label: '每 1 小时', value: '1' },
  { label: '每 4 小时（默认）', value: '4' },
  { label: '每 8 小时', value: '8' },
  { label: '每天一次（24 小时）', value: '24' },
];

interface SettingsDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  settings: DesktopSettings;
  onUpdate: (patch: Partial<DesktopSettings>) => void;
}

export default function SettingsDialog({ open, onOpenChange, settings, onUpdate }: SettingsDialogProps) {
  const [updateConfig, setUpdateConfig] = useState<UpdateAutoCheckConfig>(DEFAULT_UPDATE_AUTO_CHECK_CONFIG);
  const [savingUpdate, setSavingUpdate] = useState(false);

  useEffect(() => {
    if (!open) return;
    let disposed = false;
    desktopApi.getUpdateConfig()
      .then((cfg) => { if (!disposed && cfg) setUpdateConfig(cfg); })
      .catch(() => undefined);
    return () => { disposed = true; };
  }, [open]);

  const saveUpdateConfig = async (next: UpdateAutoCheckConfig) => {
    const previous = updateConfig;
    setUpdateConfig(next);
    setSavingUpdate(true);
    try {
      const saved = await desktopApi.setUpdateConfig(next);
      setUpdateConfig(saved);
    } catch (error) {
      setUpdateConfig(previous);
      notify.error(errorMessage(error));
    } finally {
      setSavingUpdate(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[calc(100dvh_-_5rem)] flex-col gap-0 overflow-hidden sm:max-w-lg">
        <DialogHeader className="mb-4 shrink-0 pr-6">
          <DialogTitle>设置</DialogTitle>
          <DialogDescription>窗口打开方式与筛选偏好仅保存在本机，修改后即时生效。</DialogDescription>
        </DialogHeader>
        <div className="min-h-0 flex-1 overflow-y-auto py-1 pr-1">
        <FieldGroup>
          <FieldSet>
            <FieldLegend>连接与窗口</FieldLegend>
            <Field orientation="horizontal">
              <FieldContent>
                <FieldLabel htmlFor="setting-default-detached">默认在独立窗口打开连接</FieldLabel>
                <FieldDescription>开启后，点击「连接」、双击行或从标签栏「+」打开连接时，统一在同一个独立会话窗口中以标签页打开（所有连接共用一个窗口，主窗口保持连接管理）。右键「独立窗口」可单独弹出窗口，「在主窗口连接」可放回主窗口。</FieldDescription>
              </FieldContent>
              <Switch
                id="setting-default-detached"
                aria-label="默认在独立窗口打开连接"
                checked={settings.defaultOpenDetached}
                onCheckedChange={(checked) => onUpdate({ defaultOpenDetached: checked })}
              />
            </Field>
            <Field orientation="horizontal">
              <FieldContent>
                <FieldLabel htmlFor="setting-remember-tags">重启后记住标签筛选</FieldLabel>
                <FieldDescription>下次启动应用时自动恢复当前选中的标签筛选条件（固定标签本身始终保留）。</FieldDescription>
              </FieldContent>
              <Switch
                id="setting-remember-tags"
                aria-label="重启后记住标签筛选"
                checked={settings.rememberTagFilter}
                onCheckedChange={(checked) => onUpdate({ rememberTagFilter: checked })}
              />
            </Field>
          </FieldSet>

          <FieldSet>
            <FieldLegend>系统托盘与更新</FieldLegend>
            <Field orientation="horizontal">
              <FieldContent>
                <FieldLabel htmlFor="setting-close-action">关闭主窗口时</FieldLabel>
                <FieldDescription>默认每次询问是退出程序还是最小化到托盘；选择托盘时远程连接会在后台继续运行。</FieldDescription>
              </FieldContent>
              <Select
                items={CLOSE_ACTION_ITEMS}
                value={settings.closeAction}
                onValueChange={(value) => { if (value) onUpdate({ closeAction: value as CloseWindowAction }); }}
              >
                <SelectTrigger id="setting-close-action" className="w-48 shrink-0" aria-label="关闭主窗口时的行为">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent alignItemWithTrigger={false}>
                  <SelectGroup>
                    {CLOSE_ACTION_ITEMS.map((item) => <SelectItem key={item.value} value={item.value}>{item.label}</SelectItem>)}
                  </SelectGroup>
                </SelectContent>
              </Select>
            </Field>
            <Field orientation="horizontal">
              <FieldContent>
                <FieldLabel htmlFor="setting-auto-update">后台自动检查更新</FieldLabel>
                <FieldDescription>启动后及间隔指定时间在后台静默检查 GitHub Releases 新版本，发现后弹出提示。</FieldDescription>
              </FieldContent>
              <Switch
                id="setting-auto-update"
                aria-label="后台自动检查更新"
                checked={updateConfig.enabled}
                disabled={savingUpdate}
                onCheckedChange={(checked) => void saveUpdateConfig({ ...updateConfig, enabled: checked })}
              />
            </Field>
            <Field orientation="horizontal">
              <FieldContent>
                <FieldLabel htmlFor="setting-update-interval">自动检查间隔</FieldLabel>
                <FieldDescription>后台检查更新的时间间隔（保存后立即生效）。</FieldDescription>
              </FieldContent>
              <Select
                items={UPDATE_INTERVAL_ITEMS}
                value={String(updateConfig.intervalHours)}
                onValueChange={(value) => { if (value) void saveUpdateConfig({ ...updateConfig, intervalHours: Number(value) }); }}
              >
                <SelectTrigger id="setting-update-interval" className="w-48 shrink-0" aria-label="自动检查间隔" disabled={!updateConfig.enabled || savingUpdate}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent alignItemWithTrigger={false}>
                  <SelectGroup>
                    {UPDATE_INTERVAL_ITEMS.map((item) => <SelectItem key={item.value} value={item.value}>{item.label}</SelectItem>)}
                  </SelectGroup>
                </SelectContent>
              </Select>
            </Field>
          </FieldSet>
        </FieldGroup>
        </div>
        <DialogFooter className="mt-4 shrink-0">
          <Button type="button" onClick={() => onOpenChange(false)}>保存</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
