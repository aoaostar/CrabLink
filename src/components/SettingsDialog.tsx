import { useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Field, FieldContent, FieldDescription, FieldGroup, FieldLabel, FieldLegend, FieldSet } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { DEFAULT_UPDATE_AUTO_CHECK_CONFIG, desktopApi, errorMessage, type UpdateAutoCheckConfig } from '@/api';
import { notify } from '@/lib/notify';
import { formatShortcutLabel, shortcutFromKeyboardEvent } from '@/lib/shortcut';
import type { CloseWindowAction, DesktopSettings } from '@/lib/settings';
import type { ThemeMode } from '@/lib/theme';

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

const THEME_ITEMS = [
  { label: '深色', value: 'dark' },
  { label: '明亮', value: 'light' },
  { label: '跟随系统', value: 'system' },
];

const RECONNECT_ATTEMPT_ITEMS = [
  { label: '1 次', value: '1' },
  { label: '3 次（默认）', value: '3' },
  { label: '5 次', value: '5' },
  { label: '10 次', value: '10' },
];

const RECONNECT_INTERVAL_ITEMS = [
  { label: '3 秒', value: '3' },
  { label: '5 秒（默认）', value: '5' },
  { label: '10 秒', value: '10' },
  { label: '15 秒', value: '15' },
];

interface SettingsDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  settings: DesktopSettings;
  onUpdate: (patch: Partial<DesktopSettings>) => void;
  themeMode: ThemeMode;
  onThemeModeChange: (mode: ThemeMode) => void;
}

export default function SettingsDialog({ open, onOpenChange, settings, onUpdate, themeMode, onThemeModeChange }: SettingsDialogProps) {
  const [updateConfig, setUpdateConfig] = useState<UpdateAutoCheckConfig>(DEFAULT_UPDATE_AUTO_CHECK_CONFIG);
  const [savingUpdate, setSavingUpdate] = useState(false);

  const [shortcutRaw, setShortcutRaw] = useState<string | null>(null);
  const [shortcutRecording, setShortcutRecording] = useState(false);
  const [shortcutSaving, setShortcutSaving] = useState(false);
  const [shortcutError, setShortcutError] = useState('');

  useEffect(() => {
    if (!open) return;
    let disposed = false;
    desktopApi.getUpdateConfig()
      .then((cfg) => { if (!disposed && cfg) setUpdateConfig(cfg); })
      .catch(() => undefined);
    desktopApi.getQuickSearchShortcut()
      .then((value) => { if (!disposed) setShortcutRaw(value || null); })
      .catch(() => undefined);
    setShortcutError('');
    setShortcutRecording(false);
    return () => { disposed = true; };
  }, [open]);

  const applyQuickSearchShortcut = async (next: string | null) => {
    if (shortcutSaving) return;
    setShortcutSaving(true);
    setShortcutError('');
    try {
      const saved = await desktopApi.setQuickSearchShortcut(next);
      setShortcutRaw(saved || null);
      setShortcutRecording(false);
    } catch (error) {
      setShortcutError(errorMessage(error));
    } finally {
      setShortcutSaving(false);
    }
  };

  const handleShortcutKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    event.preventDefault();
    event.stopPropagation();
    if (event.key === 'Escape' && !event.ctrlKey && !event.altKey && !event.metaKey) {
      setShortcutRecording(false);
      setShortcutError('');
      return;
    }
    const result = shortcutFromKeyboardEvent(event.nativeEvent);
    if (result.error) {
      setShortcutError(result.error);
      return;
    }
    if (result.shortcut) void applyQuickSearchShortcut(result.shortcut);
  };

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
        <div className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto py-1 pr-1">
        <FieldGroup>
          <FieldSet className="min-w-0">
            <FieldLegend>外观</FieldLegend>
            <Field orientation="horizontal">
              <FieldContent className="min-w-0">
                <FieldLabel htmlFor="setting-theme-mode">界面主题</FieldLabel>
                <FieldDescription>跟随系统时随 Windows 明暗设置自动切换；顶栏按钮可快速切换并脱离跟随。</FieldDescription>
              </FieldContent>
              <Select
                items={THEME_ITEMS}
                value={themeMode}
                onValueChange={(value) => { if (value) onThemeModeChange(value as ThemeMode); }}
              >
                <SelectTrigger id="setting-theme-mode" className="w-48 shrink-0" aria-label="界面主题">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent alignItemWithTrigger={false}>
                  <SelectGroup>
                    {THEME_ITEMS.map((item) => <SelectItem key={item.value} value={item.value}>{item.label}</SelectItem>)}
                  </SelectGroup>
                </SelectContent>
              </Select>
            </Field>
          </FieldSet>

          <FieldSet className="min-w-0">
            <FieldLegend>连接与窗口</FieldLegend>
            <Field orientation="horizontal" className="pr-3">
              <FieldContent className="min-w-0">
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
            <Field orientation="vertical" className="pr-3">
              <FieldContent className="min-w-0">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <FieldLabel htmlFor="setting-quick-search-shortcut">快速搜索全局快捷键</FieldLabel>
                  {shortcutRaw && (
                    <Button type="button" variant="ghost" size="xs" onClick={() => void applyQuickSearchShortcut(null)} disabled={shortcutSaving}>
                      清除（不启用）
                    </Button>
                  )}
                </div>
                <FieldDescription>
                  默认不启用（留空）。配置后可在任意界面呼出快速连接小窗（支持 Alt+Space、Ctrl+Space 等组合）；点击输入框直接按键录入，Esc 取消录入。也可随时通过系统托盘「快速搜索连接」或主界面搜索框右侧按钮打开。
                </FieldDescription>
                <div className="mt-2 flex items-center gap-2">
                  <Input
                    id="setting-quick-search-shortcut"
                    aria-label="快速搜索全局快捷键"
                    readOnly
                    placeholder="未启用（点击录入组合键，如 Ctrl+Space）"
                    value={shortcutRecording ? '请按下快捷键组合…' : shortcutRaw ? formatShortcutLabel(shortcutRaw) : ''}
                    disabled={shortcutSaving}
                    onFocus={() => { setShortcutRecording(true); setShortcutError(''); }}
                    onClick={() => { setShortcutRecording(true); setShortcutError(''); }}
                    onBlur={() => setShortcutRecording(false)}
                    onKeyDown={handleShortcutKeyDown}
                    className={shortcutRecording ? 'font-medium' : ''}
                  />
                </div>
                {shortcutError && <p className="mt-1.5 text-xs text-destructive" role="alert">{shortcutError}</p>}
              </FieldContent>
            </Field>
            <Field orientation="horizontal" className="pr-3">
              <FieldContent className="min-w-0">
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

          <FieldSet className="min-w-0">
            <FieldLegend>断线自动重连</FieldLegend>
            <Field orientation="horizontal" className="pr-3">
              <FieldContent className="min-w-0">
                <FieldLabel htmlFor="setting-auto-reconnect">意外断线后自动重连</FieldLabel>
                <FieldDescription>网络抖动导致断线时自动尝试恢复；手动断开、证书拒绝或连接未保存密码且未输入过密码时不会触发。</FieldDescription>
              </FieldContent>
              <Switch
                id="setting-auto-reconnect"
                aria-label="意外断线后自动重连"
                checked={settings.autoReconnect}
                onCheckedChange={(checked) => onUpdate({ autoReconnect: checked })}
              />
            </Field>
            <Field orientation="horizontal">
              <FieldContent className="min-w-0">
                <FieldLabel htmlFor="setting-reconnect-attempts">最大重连次数</FieldLabel>
                <FieldDescription>连续失败达到次数后停止重试；成功连接后计数自动清零。</FieldDescription>
              </FieldContent>
              <Select
                items={RECONNECT_ATTEMPT_ITEMS}
                value={String(settings.reconnectAttempts)}
                onValueChange={(value) => { if (value) onUpdate({ reconnectAttempts: Number(value) }); }}
              >
                <SelectTrigger id="setting-reconnect-attempts" className="w-48 shrink-0" aria-label="最大重连次数" disabled={!settings.autoReconnect}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent alignItemWithTrigger={false}>
                  <SelectGroup>
                    {RECONNECT_ATTEMPT_ITEMS.map((item) => <SelectItem key={item.value} value={item.value}>{item.label}</SelectItem>)}
                  </SelectGroup>
                </SelectContent>
              </Select>
            </Field>
            <Field orientation="horizontal">
              <FieldContent className="min-w-0">
                <FieldLabel htmlFor="setting-reconnect-interval">重连间隔</FieldLabel>
                <FieldDescription>每次自动重连尝试之间等待的时间。</FieldDescription>
              </FieldContent>
              <Select
                items={RECONNECT_INTERVAL_ITEMS}
                value={String(settings.reconnectIntervalSeconds)}
                onValueChange={(value) => { if (value) onUpdate({ reconnectIntervalSeconds: Number(value) }); }}
              >
                <SelectTrigger id="setting-reconnect-interval" className="w-48 shrink-0" aria-label="重连间隔" disabled={!settings.autoReconnect}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent alignItemWithTrigger={false}>
                  <SelectGroup>
                    {RECONNECT_INTERVAL_ITEMS.map((item) => <SelectItem key={item.value} value={item.value}>{item.label}</SelectItem>)}
                  </SelectGroup>
                </SelectContent>
              </Select>
            </Field>
          </FieldSet>

          <FieldSet className="min-w-0">
            <FieldLegend>系统托盘与更新</FieldLegend>
            <Field orientation="horizontal">
              <FieldContent className="min-w-0">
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
            <Field orientation="horizontal" className="pr-3">
              <FieldContent className="min-w-0">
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
              <FieldContent className="min-w-0">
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
