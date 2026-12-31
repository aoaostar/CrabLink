import { CopyIcon, EyeIcon, EyeOffIcon, InfoIcon, LockIcon, ShieldCheckIcon, XIcon } from 'lucide-react';
import { useEffect, useState, type FormEvent, type KeyboardEvent, type MouseEvent } from 'react';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel, FieldLegend, FieldSet } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from '@/components/ui/input-group';
import { Separator } from '@/components/ui/separator';
import { Spinner } from '@/components/ui/spinner';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { notify } from '@/lib/notify';
import { desktopApi, errorMessage, type Connection, type ConnectionInput } from '../api';

type PasswordStatus = 'loading' | 'ready' | 'error';
type FieldErrors = Partial<Record<'name' | 'host' | 'port' | 'username' | 'password' | 'tags', string>>;

export default function ConnectionEditor({ connection, duplicate = false, onClose, onSaved }: { connection?: Connection; duplicate?: boolean; onClose: () => void; onSaved: () => void }) {
  const editing = Boolean(connection && !duplicate);
  const needsSavedPassword = Boolean(connection?.has_password);
  const [name, setName] = useState(duplicate ? `${connection?.name ?? ''} 副本` : connection?.name ?? '');
  const [host, setHost] = useState(connection?.host ?? '');
  const [port, setPort] = useState<number | string>(connection?.port ?? 3389);
  const [username, setUsername] = useState(connection?.username ?? '');
  const [tags, setTags] = useState<string[]>(connection?.tags ?? []);
  const [tagDraft, setTagDraft] = useState('');
  const [password, setPassword] = useState('');
  const [passwordVisible, setPasswordVisible] = useState(false);
  const [passwordStatus, setPasswordStatus] = useState<PasswordStatus>(needsSavedPassword ? 'loading' : 'ready');
  const [passwordLoadError, setPasswordLoadError] = useState('');
  const [clearRequested, setClearRequested] = useState(false);
  const [savedPassword, setSavedPassword] = useState('');
  const [errors, setErrors] = useState<FieldErrors>({});
  const [saving, setSaving] = useState(false);
  const [retryCount, setRetryCount] = useState(0);

  useEffect(() => {
    let cancelled = false;
    if (!needsSavedPassword || !connection) {
      setPassword('');
      setSavedPassword('');
      setPasswordStatus('ready');
      setPasswordLoadError('');
      return () => { cancelled = true; };
    }
    setPasswordStatus('loading');
    setPasswordLoadError('');
    desktopApi.getPassword(connection.id)
      .then((value) => {
        if (cancelled) return;
        const resolved = value ?? '';
        setSavedPassword(resolved);
        setPassword(resolved);
        setClearRequested(false);
        setPasswordStatus('ready');
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setPasswordLoadError(errorMessage(error));
        setPasswordStatus('error');
      });
    return () => { cancelled = true; };
  }, [connection, needsSavedPassword, retryCount]);

  const clearError = (field: keyof FieldErrors) => {
    setErrors((current) => {
      if (!current[field]) return current;
      const next = { ...current };
      delete next[field];
      return next;
    });
  };

  const keepFocus = (event: MouseEvent<HTMLButtonElement>) => event.preventDefault();

  const commitTagDraft = (draft: string) => {
    const parts = draft.split(/[,，]/).map((part) => part.trim()).filter(Boolean);
    const merged = [...tags];
    for (const part of parts) {
      if (Array.from(part).length > 32) {
        setErrors((current) => ({ ...current, tags: '每个标签不能超过 32 个字符' }));
        return;
      }
      if (!merged.includes(part)) merged.push(part);
    }
    if (merged.length > 20) {
      setErrors((current) => ({ ...current, tags: '最多允许 20 个标签' }));
      return;
    }
    setTags(merged);
    setTagDraft('');
    clearError('tags');
  };

  const handleTagKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      commitTagDraft(tagDraft);
    } else if (event.key === 'Backspace' && tagDraft === '' && tags.length > 0) {
      event.preventDefault();
      setTags(tags.slice(0, -1));
      clearError('tags');
    }
  };

  const copyPassword = async () => {
    if (!password) return;
    try {
      await navigator.clipboard.writeText(password);
      notify.success('密码已复制到剪贴板');
    } catch {
      notify.error('复制失败，请显示密码后手动复制');
    }
  };

  const validate = (): FieldErrors => {
    const next: FieldErrors = {};
    const trimmedName = name.trim();
    const trimmedHost = host.trim();
    const numericPort = Number(port);
    if (!trimmedName) next.name = '请输入连接名称';
    else if (trimmedName.length > 128) next.name = '连接名称不能超过 128 个字符';
    if (!trimmedHost) next.host = '请输入主机地址';
    else if (!/^[^\s/\\@]+$/.test(trimmedHost)) next.host = '请输入主机名或 IP，不要包含 URL';
    if (!Number.isInteger(numericPort) || numericPort < 1 || numericPort > 65535) next.port = '端口范围为 1–65535';
    if (!username.trim()) next.username = '请输入 RDP 登录账号';
    else if (username.trim().length > 255) next.username = '登录账号不能超过 255 个字符';
    if (new TextEncoder().encode(password).length > 4096) next.password = '密码长度不能超过 4096 字节';
    return next;
  };

  const submit = async (event?: FormEvent) => {
    event?.preventDefault();
    if (saving) return;
    if (passwordStatus === 'loading') {
      notify.info('正在读取已保存密码，请稍候');
      return;
    }
    if (passwordStatus === 'error') {
      notify.error('已保存密码读取失败，请重试或取消');
      return;
    }
    const nextErrors = validate();
    const finalTags = [...tags];
    for (const part of tagDraft.split(/[,，]/).map((value) => value.trim()).filter(Boolean)) {
      if (!finalTags.includes(part)) finalTags.push(part);
    }
    if (finalTags.length > 20) nextErrors.tags = '最多允许 20 个标签';
    else if (finalTags.some((tag) => Array.from(tag).length > 32)) nextErrors.tags = '每个标签不能超过 32 个字符';
    setErrors(nextErrors);
    if (Object.keys(nextErrors).length > 0) return;

    const input: ConnectionInput = {
      name: name.trim(), protocol: 'rdp', host: host.trim(), port: Number(port),
      username: username.trim(),
      width: connection?.width ?? 1920, height: connection?.height ?? 1080, scaleFactor: connection?.scale_factor ?? 100,
      dynamicResolution: connection?.dynamic_resolution ?? true, clipboard: connection?.clipboard ?? true,
      tags: finalTags,
      description: connection?.description ?? '',
    };
    if (clearRequested || (needsSavedPassword && password.length === 0)) {
      input.clearPassword = true;
    } else if (password.length > 0) {
      input.password = password;
    }

    setSaving(true);
    try {
      if (editing && connection) await desktopApi.update(connection.id, input); else await desktopApi.create(input);
      notify.success(editing ? '连接已更新' : '连接已创建');
      onSaved();
    } catch (error) {
      notify.error(errorMessage(error));
    } finally {
      setSaving(false);
    }
  };

  const title = editing ? '编辑 RDP 连接' : duplicate ? '复制 RDP 连接' : '新建 RDP 连接';
  const showClearAction = passwordStatus === 'ready' && (password.length > 0 || (needsSavedPassword && !clearRequested));
  const showClearNotice = clearRequested && password.length === 0;

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !saving) onClose(); }}>
      <DialogContent
        className="max-h-[88vh] overflow-y-auto sm:max-w-lg"
        showCloseButton={!saving}
      >
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
        </DialogHeader>

        <form className="flex flex-col gap-5" onSubmit={(event) => void submit(event)} noValidate>
          <FieldGroup>
            <FieldSet>
              <FieldLegend variant="label">连接信息</FieldLegend>
              <FieldDescription>远程 Windows 主机的标识与网络地址</FieldDescription>
              <Field data-invalid={errors.name ? true : undefined}>
                <FieldLabel htmlFor="editor-name">连接名称 <span className="text-destructive">*</span></FieldLabel>
                <Input id="editor-name" value={name} onChange={(event) => { setName(event.target.value); clearError('name'); }} placeholder="例如：个人 Windows" maxLength={128} aria-invalid={Boolean(errors.name)} autoFocus={!needsSavedPassword} />
                {errors.name && <FieldError>{errors.name}</FieldError>}
              </Field>
              <FieldGroup className="grid grid-cols-[1fr_8rem] gap-4 max-[600px]:grid-cols-1">
                <Field data-invalid={errors.host ? true : undefined}>
                  <FieldLabel htmlFor="editor-host">主机地址 <span className="text-destructive">*</span></FieldLabel>
                  <Input id="editor-host" value={host} onChange={(event) => { setHost(event.target.value); clearError('host'); }} placeholder="server.local 或 IP 地址" aria-invalid={Boolean(errors.host)} />
                  {errors.host && <FieldError>{errors.host}</FieldError>}
                </Field>
                <Field data-invalid={errors.port ? true : undefined}>
                  <FieldLabel htmlFor="editor-port">RDP 端口 <span className="text-destructive">*</span></FieldLabel>
                  <Input id="editor-port" type="number" value={port} onChange={(event) => { setPort(event.target.value); clearError('port'); }} min={1} max={65535} step={1} aria-invalid={Boolean(errors.port)} />
                  {errors.port && <FieldError>{errors.port}</FieldError>}
                </Field>
              </FieldGroup>
              <Field data-invalid={errors.tags ? true : undefined}>
                <FieldLabel htmlFor="editor-tags">标签</FieldLabel>
                {tags.length > 0 && (
                  <div className="flex flex-wrap gap-1.5">
                    {tags.map((tag) => (
                      <Badge key={tag} variant="secondary" className="pr-1">
                        {tag}
                        <Button type="button" variant="ghost" size="icon-xs" className="size-4 rounded-full" aria-label={`移除标签 ${tag}`} disabled={saving} onClick={() => { setTags(tags.filter((item) => item !== tag)); clearError('tags'); }}>
                          <XIcon />
                        </Button>
                      </Badge>
                    ))}
                  </div>
                )}
                <InputGroup>
                  <InputGroupInput
                    id="editor-tags"
                    value={tagDraft}
                    onChange={(event) => {
                      const value = event.target.value;
                      if (/[,，]/.test(value)) commitTagDraft(value);
                      else { setTagDraft(value); clearError('tags'); }
                    }}
                    onKeyDown={handleTagKeyDown}
                    placeholder="输入标签后按 Enter 或逗号添加"
                    maxLength={64}
                    aria-invalid={Boolean(errors.tags)}
                    disabled={saving}
                  />
                  <InputGroupAddon align="inline-end">
                    <InputGroupButton type="button" onClick={() => commitTagDraft(tagDraft)} disabled={!tagDraft.trim() || tags.length >= 20 || saving}>添加</InputGroupButton>
                  </InputGroupAddon>
                </InputGroup>
                <FieldDescription>用于筛选与分类连接，最多 20 个标签，每个不超过 32 个字符</FieldDescription>
                {errors.tags && <FieldError>{errors.tags}</FieldError>}
              </Field>
            </FieldSet>

            <Separator />

            <FieldSet>
              <div className="flex items-center justify-between gap-3">
                <div className="flex flex-col gap-1">
                  <FieldLegend variant="label" className="mb-0">登录凭据</FieldLegend>
                  <FieldDescription>用于身份验证的 Windows 账户信息，域账户可填写 DOMAIN\user</FieldDescription>
                </div>
                <Badge variant="secondary"><LockIcon data-icon="inline-start" />AES-256-GCM</Badge>
              </div>
              <Field data-invalid={errors.username ? true : undefined}>
                <FieldLabel htmlFor="editor-username">登录账号 <span className="text-destructive">*</span></FieldLabel>
                <Input id="editor-username" value={username} onChange={(event) => { setUsername(event.target.value); clearError('username'); }} placeholder="user 或 DOMAIN\user" autoComplete="off" aria-invalid={Boolean(errors.username)} />
                {errors.username && <FieldError>{errors.username}</FieldError>}
              </Field>

              <Field data-invalid={errors.password ? true : undefined}>
                <div className="flex w-full items-center justify-between gap-3">
                  <FieldLabel htmlFor="editor-password">RDP 密码 <span className="font-normal text-muted-foreground">（可选）</span></FieldLabel>
                  {showClearAction && !showClearNotice && (
                    <Button type="button" variant="link" size="xs" className="h-auto p-0" onClick={() => { setPassword(''); setClearRequested(true); setPasswordVisible(false); }}>清除密码</Button>
                  )}
                </div>
                {passwordStatus === 'error' ? (
                  <Alert variant="destructive">
                    <InfoIcon />
                    <AlertTitle>无法读取已保存密码</AlertTitle>
                    <AlertDescription className="flex flex-col items-start gap-2">
                      <span className="break-all">{passwordLoadError}</span>
                      <Button type="button" size="sm" variant="outline" onClick={() => setRetryCount((value) => value + 1)}>重试</Button>
                    </AlertDescription>
                  </Alert>
                ) : (
                  <InputGroup>
                    <InputGroupInput
                      id="editor-password"
                      type={passwordVisible ? 'text' : 'password'}
                      value={password}
                      onChange={(event) => { setPassword(event.target.value); setClearRequested(false); clearError('password'); }}
                      placeholder={passwordStatus === 'loading' ? '正在读取已保存密码…' : needsSavedPassword ? '输入新密码，或留空清除密码' : '输入 RDP 密码（可留空，连接时再输入）'}
                      autoComplete="new-password"
                      disabled={passwordStatus === 'loading' || saving}
                      aria-invalid={Boolean(errors.password)}
                    />
                    <InputGroupAddon align="inline-end">
                      <Tooltip>
                        <TooltipTrigger render={
                          <InputGroupButton type="button" onMouseDown={keepFocus} onClick={() => setPasswordVisible((visible) => !visible)} aria-label={passwordVisible ? '隐藏密码' : '显示密码'} disabled={!password}>
                            {passwordVisible ? <EyeIcon /> : <EyeOffIcon />}
                          </InputGroupButton>
                        } />
                        <TooltipContent>{passwordVisible ? '隐藏密码' : '显示密码'}</TooltipContent>
                      </Tooltip>
                      <Tooltip>
                        <TooltipTrigger render={
                          <InputGroupButton type="button" onMouseDown={keepFocus} onClick={() => void copyPassword()} aria-label="复制密码" disabled={!password}>
                            <CopyIcon />
                          </InputGroupButton>
                        } />
                        <TooltipContent>复制密码</TooltipContent>
                      </Tooltip>
                    </InputGroupAddon>
                  </InputGroup>
                )}
                {errors.password && <FieldError>{errors.password}</FieldError>}
                {showClearNotice ? (
                  <Alert>
                    <AlertDescription className="flex items-center justify-between gap-3 text-foreground">
                      <span>保存后将删除数据库中已保存的密码</span>
                      <Button type="button" variant="link" size="xs" onClick={() => { setPassword(savedPassword); setClearRequested(false); }}>撤销</Button>
                    </AlertDescription>
                  </Alert>
                ) : passwordStatus === 'ready' && password.length > 0 ? (
                  <FieldDescription className="flex items-center gap-1.5 text-xs">
                    <LockIcon className="size-3" />{password === savedPassword ? '已读取数据库中的密码，点击右侧图标查看或复制' : '保存后密码将加密写入本地数据库'}
                  </FieldDescription>
                ) : null}
              </Field>
            </FieldSet>
          </FieldGroup>

          <DialogFooter className="mx-0 mb-0 sm:justify-between">
            <span className="flex items-center gap-1.5 self-center text-xs text-muted-foreground max-[600px]:hidden"><ShieldCheckIcon className="size-3.5" />仅保存在本机</span>
            <div className="flex items-center gap-2">
              <Button type="button" variant="outline" onClick={onClose} disabled={saving}>取消</Button>
              <Button type="submit" disabled={saving || passwordStatus === 'loading'}>
                {saving && <Spinner aria-hidden="true" data-icon="inline-start" />}
                保存连接
              </Button>
            </div>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
