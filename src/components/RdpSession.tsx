import { Popover } from '@base-ui/react/popover';
import { CameraIcon, ClipboardCopyIcon, ExternalLinkIcon, LockIcon, MaximizeIcon, MonitorIcon, PanelTopIcon, RefreshCwIcon, SendIcon, SignalIcon, SquareIcon } from 'lucide-react';
import { type PointerEvent as ReactPointerEvent, useCallback, useEffect, useRef, useState } from 'react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { AlertDialog, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from '@/components/ui/alert-dialog';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardFooter, CardHeader } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Separator } from '@/components/ui/separator';
import { Spinner } from '@/components/ui/spinner';
import { Switch } from '@/components/ui/switch';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { notify } from '@/lib/notify';
import { loadDesktopSettings } from '@/lib/settings';
import { captureThumbnail, removeThumbnail, setThumbnail } from '@/lib/thumbnails';
import { desktopApi, errorMessage, type Connection, type LocalSession } from '../api';
import { encodeInput } from '../rdp/protocol';
import RdpCanvas, { type RdpCanvasHandle, type ScaleMode } from './RdpCanvas';

type Phase = 'ready' | 'connecting' | 'certificate' | 'connected' | 'reconnecting' | 'closed' | 'error';

const SCALE_ITEMS: Array<{ label: string; value: ScaleMode }> = [
  { label: '适应窗口', value: 'fit' },
  { label: '实际像素', value: 'real' },
  { label: '填满区域', value: 'full' },
];

export default function RdpSession({
  connection,
  visible,
  onClose,
  onDetach,
  onReattach,
  autoStart = false,
  attachSessionId,
  reconnectNonce,
  onSessionIdChange,
  onPhaseChange,
  tabKey,
}: {
  connection: Connection;
  visible: boolean;
  onClose: () => void;
  onDetach?: () => void;
  onReattach?: () => void;
  autoStart?: boolean;
  attachSessionId?: string;
  /** Increment to trigger an external reconnect (e.g. from tab context menu). */
  reconnectNonce?: number;
  onSessionIdChange?: (sessionId: string) => void;
  onPhaseChange?: (connected: boolean) => void;
  /** 会话标签 key，用于标签悬停缩略图。 */
  tabKey?: string;
}) {
  const socketRef = useRef<WebSocket | null>(null);
  const ticketRef = useRef<LocalSession | null>(null);
  const sessionPassword = useRef('');
  const sessionIdRef = useRef<string | null>(attachSessionId ?? null);
  const reclaimTimerRef = useRef<number | null>(null);
  const unmountedRef = useRef(false);
  const onSessionIdChangeRef = useRef(onSessionIdChange);
  const onPhaseChangeRef = useRef(onPhaseChange);
  onSessionIdChangeRef.current = onSessionIdChange;
  onPhaseChangeRef.current = onPhaseChange;
  const canvasRef = useRef<RdpCanvasHandle>(null);
  const phaseRef = useRef<Phase>('ready');
  const visibleRef = useRef(visible);
  const frameBytes = useRef(0);
  const frameCount = useRef(0);
  const [phase, setPhase] = useState<Phase>('ready');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [certificate, setCertificate] = useState<{ fingerprint: string; changed: boolean } | null>(null);
  const [resolution, setResolution] = useState({ width: 0, height: 0 });
  const [mode, setMode] = useState<ScaleMode>('fit');
  const [autoResize, setAutoResize] = useState(connection.dynamic_resolution);
  const [clipboard, setClipboard] = useState(connection.clipboard);
  const [stats, setStats] = useState({ fps: 0, mbps: 0, rtt: 0, connectMs: 0 });
  const [panelOpen, setPanelOpen] = useState(false);
  const [appVersion, setAppVersion] = useState('');
  const manualDisconnectRef = useRef(false);
  const autoReconnectAttemptsRef = useRef(0);
  const autoReconnectTimerRef = useRef<number | null>(null);
  const surfaceRef = useRef<HTMLDivElement>(null);
  const triggerWrapRef = useRef<HTMLDivElement>(null);
  const [buttonPos, setButtonPos] = useState<{ x: number; y: number } | null>(null);
  const [draggingButton, setDraggingButton] = useState(false);
  const dragRef = useRef<{ pointerId: number; startX: number; startY: number; originX: number; originY: number; moved: boolean } | null>(null);
  const suppressClickRef = useRef(false);
  visibleRef.current = visible;

  const clampButtonPos = useCallback((x: number, y: number) => {
    const surface = surfaceRef.current;
    const wrapper = triggerWrapRef.current;
    const width = surface?.clientWidth || window.innerWidth || 1280;
    const height = surface?.clientHeight || window.innerHeight || 720;
    const btnWidth = wrapper?.offsetWidth || 36;
    const btnHeight = wrapper?.offsetHeight || 36;
    return {
      x: Math.min(Math.max(0, Math.round(x)), Math.max(0, width - btnWidth)),
      y: Math.min(Math.max(0, Math.round(y)), Math.max(0, height - btnHeight)),
    };
  }, []);

  useEffect(() => {
    const surface = surfaceRef.current;
    if (!surface) return;
    const observer = new ResizeObserver(() => {
      setButtonPos((previous) => previous ? clampButtonPos(previous.x, previous.y) : null);
    });
    observer.observe(surface);
    return () => observer.disconnect();
  }, [clampButtonPos]);

  const handleButtonPointerDown = (event: ReactPointerEvent<HTMLButtonElement>) => {
    if (event.button !== 0) return;
    const surface = surfaceRef.current;
    if (!surface) return;
    const surfaceRect = surface.getBoundingClientRect();
    const buttonRect = event.currentTarget.getBoundingClientRect();
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      originX: buttonPos ? buttonPos.x : buttonRect.left - surfaceRect.left,
      originY: buttonPos ? buttonPos.y : buttonRect.top - surfaceRect.top,
      moved: false,
    };
    try { event.currentTarget.setPointerCapture(event.pointerId); } catch { /* ignore */ }
  };

  const handleButtonPointerMove = (event: ReactPointerEvent<HTMLButtonElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const dx = event.clientX - drag.startX;
    const dy = event.clientY - drag.startY;
    if (!drag.moved && Math.hypot(dx, dy) < 4) return;
    if (!drag.moved) {
      drag.moved = true;
      setDraggingButton(true);
      setPanelOpen(false);
    }
    setButtonPos(clampButtonPos(drag.originX + dx, drag.originY + dy));
  };

  const finishButtonDrag = (event: ReactPointerEvent<HTMLButtonElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    if (drag.moved) {
      suppressClickRef.current = true;
      window.setTimeout(() => { suppressClickRef.current = false; }, 0);
    }
    dragRef.current = null;
    setDraggingButton(false);
    try { event.currentTarget.releasePointerCapture(event.pointerId); } catch { /* ignore */ }
  };

  const connectStartedAt = useRef<number | null>(null);
  const clearAutoReconnect = useCallback(() => {
    if (autoReconnectTimerRef.current !== null) {
      window.clearTimeout(autoReconnectTimerRef.current);
      autoReconnectTimerRef.current = null;
    }
  }, []);
  const updatePhase = useCallback((next: Phase) => {
    if (next === 'connected') autoReconnectAttemptsRef.current = 0;
    if (next === 'connecting' && phaseRef.current !== 'reconnecting') connectStartedAt.current = Date.now();
    phaseRef.current = next;
    setPhase(next);
    if (next === 'connected' && connectStartedAt.current !== null) {
      const connectMs = Date.now() - connectStartedAt.current;
      connectStartedAt.current = null;
      setStats((previous) => ({ ...previous, connectMs }));
    }
    onPhaseChangeRef.current?.(next === 'connected');
  }, []);
  const send = useCallback((data: string | ArrayBuffer) => {
    const socket = socketRef.current;
    if (!socket || socket.readyState !== WebSocket.OPEN) return false;
    socket.send(data);
    return true;
  }, []);

  const connectRef = useRef<() => void>(() => undefined);

  // 意外断线（非手动断开、非证书拒绝、非跨窗口接管）时按用户策略做有限次自动重连。
  const tryScheduleAutoReconnect = useCallback((): boolean => {
    if (manualDisconnectRef.current || unmountedRef.current) return false;
    const config = loadDesktopSettings();
    if (!config.autoReconnect) return false;
    if (!connection.has_password && !sessionPassword.current) return false;
    if (autoReconnectAttemptsRef.current >= config.reconnectAttempts) {
      if (config.reconnectAttempts > 0) notify.warning(`自动重连 ${config.reconnectAttempts} 次仍未成功，已停止重试`);
      return false;
    }
    autoReconnectAttemptsRef.current += 1;
    updatePhase('reconnecting');
    notify.info(`连接已断开，${config.reconnectIntervalSeconds} 秒后自动重连（第 ${autoReconnectAttemptsRef.current}/${config.reconnectAttempts} 次）`);
    autoReconnectTimerRef.current = window.setTimeout(() => {
      autoReconnectTimerRef.current = null;
      if (!unmountedRef.current) void connectRef.current();
    }, config.reconnectIntervalSeconds * 1000);
    return true;
  }, [connection.has_password, updatePhase]);

  const wireSocket = useCallback((ticket: LocalSession, start?: { password: string }) => {
    ticketRef.current = ticket;
    if (ticket.sessionId) {
      sessionIdRef.current = ticket.sessionId;
      onSessionIdChangeRef.current?.(ticket.sessionId);
    }
    const socket = new WebSocket(ticket.url);
    socket.binaryType = 'arraybuffer';
    socketRef.current = socket;
    socket.onopen = () => {
      if (socketRef.current !== socket) return;
      if (start) {
        sessionPassword.current = start.password;
        send(JSON.stringify({ type: 'start', password: start.password || undefined, width: connection.width, height: connection.height, scale_factor: connection.scale_factor, clipboard }));
        setPassword('');
      }
    };
    socket.onmessage = (event) => {
      if (socketRef.current !== socket) return;
      if (event.data instanceof ArrayBuffer) { canvasRef.current?.accept(event.data); return; }
      let message: Record<string, unknown>;
      try { message = JSON.parse(String(event.data)); } catch { return; }
      switch (message.type) {
        case 'state': {
          const status = String(message.status);
          if (status === 'connected') updatePhase('connected');
          else if (status === 'reconnecting') updatePhase('reconnecting');
          else if (status === 'connecting') updatePhase('connecting');
          else if (status === 'closed' && phaseRef.current !== 'error') updatePhase('closed');
          if (status === 'warning' && message.message) notify.warning(String(message.message));
          break;
        }
        case 'desktop':
          setResolution((previous) => previous.width === message.width && previous.height === message.height ? previous : { width: Number(message.width), height: Number(message.height) });
          break;
        case 'certificate':
          setCertificate({ fingerprint: String(message.fingerprint), changed: Boolean(message.changed) });
          updatePhase('certificate');
          break;
        case 'clipboard_read':
          if (!visibleRef.current) break;
          void navigator.clipboard.readText().then((text) => send(JSON.stringify({ type: 'clipboard_text', text }))).catch(() => notify.warning('请在 WebView 中允许剪贴板读取，或使用发送按钮'));
          break;
        case 'clipboard_text':
          if (!visibleRef.current) break;
          void navigator.clipboard.writeText(String(message.text ?? '')).then(() => notify.success('已接收远端文本')).catch(() => notify.warning('无法写入本地剪贴板'));
          break;
        case 'network':
          setStats((previous) => ({ ...previous, rtt: Number(message.rtt_ms ?? 0) }));
          break;
        case 'error': {
          const text = String(message.message ?? 'RDP 会话失败');
          setError(text);
          updatePhase('error');
          notify.error(text);
          break;
        }
        default: break;
      }
    };
    socket.onclose = (event: CloseEvent) => {
      if (socketRef.current !== socket) return;
      socketRef.current = null;
      if (ticketRef.current?.id === ticket.id) ticketRef.current = null;
      // Code 4000 means another window attached and took over the live session.
      // Keep the current desktop frame on screen and reclaim after a delay if the
      // target window fails to adopt it (this tab remains mounted).
      if (event.code === 4000) {
        if (reclaimTimerRef.current !== null) window.clearTimeout(reclaimTimerRef.current);
        reclaimTimerRef.current = window.setTimeout(() => {
          reclaimTimerRef.current = null;
          const sessionId = sessionIdRef.current;
          if (!unmountedRef.current && !socketRef.current && sessionId) void attachExisting(sessionId);
        }, 1500);
        return;
      }
      if (!['closed', 'error', 'ready'].includes(phaseRef.current)) {
        if (tryScheduleAutoReconnect()) return;
        updatePhase('closed');
      }
    };
    socket.onerror = () => {
      if (socketRef.current === socket && phaseRef.current === 'connecting') setError('无法建立本地安全会话通道');
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [clipboard, connection, send, updatePhase, tryScheduleAutoReconnect]);

  const attachExisting = useCallback(async (sessionId: string) => {
    if (!sessionId) return;
    socketRef.current?.close();
    setError('');
    setCertificate(null);
    updatePhase('connecting');
    try {
      const ticket = await desktopApi.attachRdp(sessionId);
      if (unmountedRef.current) return;
      wireSocket(ticket);
    } catch (cause) {
      if (unmountedRef.current) return;
      const text = errorMessage(cause);
      setError(text);
      updatePhase('error');
    }
  }, [updatePhase, wireSocket]);

  const connect = useCallback(async () => {
    const transientPassword = password || sessionPassword.current;
    if (!connection.has_password && !transientPassword) { notify.warning('请输入本次 RDP 密码'); return; }
    manualDisconnectRef.current = false;
    clearAutoReconnect();
    if (reclaimTimerRef.current !== null) { window.clearTimeout(reclaimTimerRef.current); reclaimTimerRef.current = null; }
    const previousTicket = ticketRef.current;
    ticketRef.current = null;
    socketRef.current?.close();
    const previousSessionId = previousTicket ? (previousTicket.sessionId ?? previousTicket.id) : sessionIdRef.current;
    if (previousSessionId) void desktopApi.stopRdp(previousSessionId).catch(() => undefined);
    sessionIdRef.current = null;
    setError('');
    setCertificate(null);
    updatePhase('connecting');
    try {
      const ticket = await desktopApi.prepareRdp(connection.id);
      if (unmountedRef.current) {
        void desktopApi.stopRdp(ticket.sessionId ?? ticket.id).catch(() => undefined);
        return;
      }
      wireSocket(ticket, { password: transientPassword });
    } catch (cause) {
      if (unmountedRef.current) return;
      setError(errorMessage(cause));
      updatePhase('error');
    }
  }, [connection, password, updatePhase, wireSocket, clearAutoReconnect]);
  connectRef.current = connect;

  const autoAttempted = useRef(false);
  useEffect(() => {
    if (autoAttempted.current || phaseRef.current !== 'ready') return;
    if (attachSessionId) {
      autoAttempted.current = true;
      void attachExisting(attachSessionId);
      return;
    }
    if (!visible && !autoStart) return;
    if (!connection.has_password && !sessionPassword.current) return;
    autoAttempted.current = true;
    void connect();
  }, [attachSessionId, autoStart, attachExisting, connect, connection.has_password, visible]);

  const handledReconnectNonce = useRef(reconnectNonce ?? 0);
  useEffect(() => {
    const next = reconnectNonce ?? 0;
    if (next === handledReconnectNonce.current) return;
    handledReconnectNonce.current = next;
    void connect();
  }, [reconnectNonce, connect]);

  const disconnect = useCallback(() => {
    manualDisconnectRef.current = true;
    clearAutoReconnect();
    send(JSON.stringify({ type: 'close' }));
    canvasRef.current?.release();
    socketRef.current?.close();
    socketRef.current = null;
    const id = sessionIdRef.current ?? ticketRef.current?.sessionId ?? ticketRef.current?.id;
    if (id) void desktopApi.stopRdp(id).catch(() => undefined);
    ticketRef.current = null;
    updatePhase('closed');
  }, [send, updatePhase, clearAutoReconnect]);

  useEffect(() => () => {
    unmountedRef.current = true;
    clearAutoReconnect();
    if (reclaimTimerRef.current !== null) window.clearTimeout(reclaimTimerRef.current);
    socketRef.current?.close();
    // Do NOT stop the backend RDP session on unmount: tab removal either performs
    // a handoff or explicitly stops the session by session_id. Orphaned sockets are
    // reclaimed by the backend detach grace period.
    sessionPassword.current = '';
  }, []);

  useEffect(() => {
    const timer = setInterval(() => {
      setStats((previous) => ({ ...previous, fps: frameCount.current, mbps: frameBytes.current * 8 / 1_000_000 }));
      frameCount.current = 0;
      frameBytes.current = 0;
    }, 1000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    let active = true;
    desktopApi.getAppVersion().then((value) => { if (active) setAppVersion(value); }).catch(() => undefined);
    return () => { active = false; };
  }, []);

  // 标签悬停缩略图：每 8 秒保存一帧压缩预览，标签关闭时清理。
  useEffect(() => {
    if (!tabKey) return;
    const capture = async () => {
      if (phaseRef.current !== 'connected') return;
      const dataUrl = await captureThumbnail(() => canvasRef.current?.snapshot() ?? Promise.resolve(null));
      if (dataUrl) setThumbnail(tabKey, dataUrl);
    };
    void capture();
    const timer = window.setInterval(() => { void capture(); }, 8000);
    return () => { window.clearInterval(timer); removeThumbnail(tabKey); };
  }, [tabKey]);

  const copyDiagnostics = async () => {
    const lines = [
      'CrabLink 诊断信息',
      `版本: ${appVersion ? `v${appVersion}` : '未知'}`,
      `连接: ${connection.name}（${connection.host}:${connection.port}）`,
      `账号: ${connection.username || '未填写'}`,
      `阶段: ${phaseLabel(phase)}${stats.connectMs ? ` · 接入耗时 ${(stats.connectMs / 1000).toFixed(1)} s` : ''}`,
      `错误: ${error || '无'}`,
      `分辨率: ${resolution.width ? `${resolution.width} × ${resolution.height}` : '未知'}`,
      `帧率: ${stats.fps} FPS · 带宽: ${stats.mbps.toFixed(1)} Mbps · 延迟: ${stats.rtt ? `${stats.rtt} ms` : '未上报'}`,
      `缩放: ${mode} · 动态分辨率: ${autoResize ? '开' : '关'} · 剪贴板: ${clipboard ? '开' : '关'}`,
      `时间: ${new Date().toLocaleString('zh-CN', { hour12: false })}`,
    ];
    try {
      await navigator.clipboard.writeText(lines.join('\n'));
      notify.success('诊断信息已复制到剪贴板');
    } catch {
      notify.error('无法写入本地剪贴板');
    }
  };

  const answerCertificate = (accept: boolean) => {
    if (!certificate) return;
    send(JSON.stringify({ type: 'certificate_decision', fingerprint: certificate.fingerprint, accept }));
    setCertificate(null);
    updatePhase(accept ? 'connecting' : 'closed');
  };

  const sendLocalClipboard = async () => {
    if (!visibleRef.current) return;
    try {
      const text = await navigator.clipboard.readText();
      if (!text) { notify.info('本地剪贴板中没有文本'); return; }
      if (send(JSON.stringify({ type: 'clipboard_text', text }))) notify.success('本地剪贴板已发送');
      else notify.warning('会话尚未连接');
    } catch { notify.error('无法读取本地剪贴板'); }
    canvasRef.current?.focus();
  };

  const sendCombo = () => {
    for (const key of [{ code: 0x1d, extended: false }, { code: 0x38, extended: false }, { code: 0x53, extended: true }]) send(encodeInput('keydown', key));
    for (const key of [{ code: 0x53, extended: true }, { code: 0x38, extended: false }, { code: 0x1d, extended: false }]) send(encodeInput('keyup', key));
    canvasRef.current?.focus();
  };

  const snapshot = async () => {
    const blob = await canvasRef.current?.snapshot();
    if (!blob) return;
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `${connection.name}-${new Date().toISOString().replaceAll(':', '-')}.png`;
    anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const active = phase === 'connected';
  const signalColor = active
    ? stats.rtt >= 150 ? 'text-amber-500' : 'text-emerald-500'
    : phase === 'connecting' || phase === 'reconnecting' ? 'text-amber-500 animate-pulse' : 'text-muted-foreground';

  return (
    <section className="flex size-full min-h-0 min-w-0 flex-1 flex-col bg-black" style={{ display: visible ? undefined : 'none' }}>
      <div ref={surfaceRef} className="relative min-h-0 flex-1 overflow-hidden bg-black">
        <RdpCanvas ref={canvasRef} active={active && visible} mode={mode} autoResize={autoResize} send={send} onResolution={(width, height) => setResolution((previous) => previous.width === width && previous.height === height ? previous : { width, height })} onFrame={(bytes) => { frameBytes.current += bytes; frameCount.current += 1; }} onInputError={setError} />

        <div
          ref={triggerWrapRef}
          data-testid="signal-button-anchor"
          className={`absolute z-20 ${buttonPos ? '' : 'right-3 bottom-3'}`}
          style={buttonPos ? { left: buttonPos.x, top: buttonPos.y } : undefined}
        >
          <Popover.Root open={panelOpen} onOpenChange={(open, details) => {
            if (open && details.reason === 'trigger-press' && suppressClickRef.current) {
              details.cancel();
              return;
            }
            setPanelOpen(open);
          }}>
            <Popover.Trigger render={
              <Button
                variant="secondary"
                size="icon-lg"
                aria-label="连接状态与快捷操作"
                title="连接指标与快捷操作（可拖拽移动）"
                className={`rounded-full border bg-background/85 shadow-lg backdrop-blur-sm hover:bg-background ${draggingButton ? 'cursor-grabbing' : 'cursor-grab'} touch-none`}
                onPointerDown={handleButtonPointerDown}
                onPointerMove={handleButtonPointerMove}
                onPointerUp={finishButtonDrag}
                onPointerCancel={finishButtonDrag}
                onClick={(event) => {
                  if (!suppressClickRef.current) return;
                  event.preventDefault();
                  event.stopPropagation();
                  (event as { preventBaseUIHandler?: () => void }).preventBaseUIHandler?.();
                }}
              >
                <SignalIcon className={`size-5 ${signalColor}`} />
              </Button>
            } />
            <Popover.Portal>
              <Popover.Positioner side="top" align="end" sideOffset={10} className="z-50">
                <Popover.Popup className="w-80 rounded-xl border bg-popover p-3 text-popover-foreground shadow-xl outline-none">
                  <div className="flex items-center justify-between gap-2">
                    <div className="min-w-0">
                      <p className="truncate text-xs font-semibold">{connection.name}</p>
                      <p className="truncate text-[11px] text-muted-foreground">{connection.username}@{connection.host}:{connection.port}</p>
                    </div>
                    <Badge variant={phase === 'error' ? 'destructive' : active ? 'default' : 'secondary'}>{phaseLabel(phase)}</Badge>
                  </div>

                  <div className="mt-2.5 grid grid-cols-2 gap-1.5 text-xs tabular-nums">
                    <div className="rounded-lg bg-muted/70 px-2.5 py-1.5"><div className="text-[10px] text-muted-foreground">分辨率</div><div className="font-medium">{resolution.width ? `${resolution.width} × ${resolution.height}` : '等待中'}</div></div>
                    <div className="rounded-lg bg-muted/70 px-2.5 py-1.5"><div className="text-[10px] text-muted-foreground">帧率</div><div className="font-medium">{stats.fps} FPS</div></div>
                    <div className="rounded-lg bg-muted/70 px-2.5 py-1.5"><div className="text-[10px] text-muted-foreground">带宽</div><div className="font-medium">{stats.mbps.toFixed(1)} Mbps</div></div>
                    <div className="rounded-lg bg-muted/70 px-2.5 py-1.5" title={stats.rtt ? '服务器上报的往返延迟' : '服务器尚未上报网络延迟，部分 Windows 主机不会下发该指标'}>
                      <div className="text-[10px] text-muted-foreground">网络延迟</div>
                      <div className="font-medium">{stats.rtt ? `RTT ${stats.rtt} ms` : '—'}</div>
                    </div>
                  </div>

                  <Separator className="my-2.5" />
                  <div className="flex flex-wrap items-center gap-1.5">
                    {phase === 'ready' || phase === 'closed' || phase === 'error'
                      ? <Button size="sm" onClick={() => void connect()}><MonitorIcon data-icon="inline-start" />连接桌面</Button>
                      : <><Button size="sm" variant="outline" aria-label="重新连接" onClick={() => void connect()}><RefreshCwIcon data-icon="inline-start" />重新连接</Button><Button size="sm" variant="destructive" onClick={disconnect}><SquareIcon data-icon="inline-start" />断开</Button></>}
                    <Button size="sm" variant="ghost" onClick={onClose}>关闭</Button>
                  </div>
                  <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                    <Tooltip>
                      <TooltipTrigger render={<Button variant="outline" size="icon-sm" onClick={() => void snapshot()} disabled={!resolution.width} aria-label="桌面截图"><CameraIcon /></Button>} />
                      <TooltipContent>保存当前桌面为 PNG</TooltipContent>
                    </Tooltip>
                    <Tooltip>
                      <TooltipTrigger render={<Button variant="outline" size="icon-sm" onClick={() => void canvasRef.current?.fullscreen().catch(() => notify.error('无法切换全屏'))} aria-label="桌面全屏"><MaximizeIcon /></Button>} />
                      <TooltipContent>切换全屏</TooltipContent>
                    </Tooltip>
                    {onDetach && (
                      <Tooltip>
                        <TooltipTrigger render={<Button variant="outline" size="icon-sm" onClick={onDetach} aria-label="弹出独立窗口"><ExternalLinkIcon /></Button>} />
                        <TooltipContent>弹出为独立窗口</TooltipContent>
                      </Tooltip>
                    )}
                    {onReattach && (
                      <Tooltip>
                        <TooltipTrigger render={<Button variant="outline" size="icon-sm" onClick={onReattach} aria-label="合并回主窗口"><PanelTopIcon /></Button>} />
                        <TooltipContent>合并回主窗口</TooltipContent>
                      </Tooltip>
                    )}
                    <Button variant="outline" size="sm" aria-label="发送剪贴板" onClick={() => void sendLocalClipboard()} disabled={!active}><SendIcon data-icon="inline-start" />发送剪贴板</Button>
                    <Button variant="outline" size="sm" aria-label="Ctrl Alt Del" onClick={sendCombo} disabled={!active}>Ctrl Alt Del</Button>
                  </div>

                  <Separator className="my-2.5" />
                  <div className="flex flex-col gap-2 text-xs text-muted-foreground">
                    <div className="flex items-center justify-between gap-2">
                      <span>画面缩放</span>
                      <Select items={SCALE_ITEMS} value={mode} onValueChange={(value) => { if (value) setMode(value as ScaleMode); }}>
                        <SelectTrigger size="sm" className="w-32" aria-label="桌面缩放">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent alignItemWithTrigger={false}>
                          <SelectGroup>
                            {SCALE_ITEMS.map((item) => <SelectItem key={item.value} value={item.value}>{item.label}</SelectItem>)}
                          </SelectGroup>
                        </SelectContent>
                      </Select>
                    </div>
                    <div className="flex items-center justify-between gap-2" title="根据窗口和 DPI 调整远端分辨率">
                      <span>动态分辨率</span>
                      <Switch checked={autoResize} onCheckedChange={(checked) => setAutoResize(checked)} aria-label="桌面动态分辨率" />
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <span>剪贴板同步</span>
                      <Switch checked={clipboard} onCheckedChange={(checked) => setClipboard(checked)} size="sm" aria-label="桌面剪贴板" disabled={phase === 'connecting' || active} title={phase === 'connecting' || active ? '连接期间无法修改，断开后可切换' : '连接时同步本地与远端文本剪贴板'} />
                    </div>
                  </div>
                  <p className="mt-2.5 flex items-center gap-1 text-[10px] text-muted-foreground"><LockIcon className="size-3" />本地回环通道 · 配置不上传{stats.connectMs ? ` · 接入耗时 ${(stats.connectMs / 1000).toFixed(1)} s` : ''}</p>
                  <Button variant="ghost" size="xs" className="mt-1.5 w-full justify-start text-muted-foreground" aria-label="复制诊断信息" onClick={() => void copyDiagnostics()}>
                    <ClipboardCopyIcon data-icon="inline-start" />复制诊断信息（排障用）
                  </Button>
                </Popover.Popup>
              </Popover.Positioner>
            </Popover.Portal>
          </Popover.Root>
        </div>

        {phase === 'ready' && !connection.has_password && (
          <div className="absolute inset-0 grid place-items-center bg-background/80 p-6 backdrop-blur-xs">
            <div className="flex w-full max-w-xs flex-col gap-2.5 rounded-xl border bg-card p-4 shadow-lg">
              <p className="text-xs text-muted-foreground">输入 {connection.host} 的 RDP 密码后直接连接</p>
              <Input
                type="password"
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                placeholder="输入本次 RDP 密码"
                aria-label="桌面本次 RDP 密码"
                autoFocus
                onKeyDown={(event) => { if (event.key === 'Enter') void connect(); }}
              />
              <Button aria-label="开始 RDP 会话" onClick={() => void connect()}><MonitorIcon data-icon="inline-start" />连接</Button>
            </div>
          </div>
        )}
        {(phase === 'connecting' || phase === 'reconnecting' || phase === 'certificate') && (
          <div className="absolute inset-0 z-10 grid place-items-center bg-background/80 p-6 backdrop-blur-xs">
            <div className="flex flex-col items-center gap-3 text-sm text-muted-foreground">
              <Spinner className="size-6" />
              <span>{phase === 'reconnecting' ? '正在重新连接' : phase === 'certificate' ? '等待确认服务器证书' : '正在建立本地 RDP 会话'}</span>
            </div>
          </div>
        )}
        {(phase === 'closed' || phase === 'error') && (
          <div className="absolute inset-0 z-10 grid place-items-center bg-background/80 p-6 backdrop-blur-xs">
            <Card className="w-full max-w-md text-center">
              <CardHeader><h3 className="text-base font-semibold">{phase === 'error' ? '连接失败' : '会话已断开'}</h3></CardHeader>
              <CardContent className="flex flex-col gap-3">
                {error && <Alert variant="destructive"><AlertDescription className="break-words">{error}</AlertDescription></Alert>}
                {!connection.has_password && (
                  <Input type="password" value={password} onChange={(event) => setPassword(event.target.value)} placeholder="输入本次 RDP 密码（留空沿用上次输入）" aria-label="重连 RDP 密码" onKeyDown={(event) => { if (event.key === 'Enter') void connect(); }} />
                )}
              </CardContent>
              <CardFooter className="justify-center bg-transparent">
                <Button onClick={() => void connect()}><RefreshCwIcon data-icon="inline-start" />重新连接</Button>
              </CardFooter>
            </Card>
          </div>
        )}
      </div>

      <AlertDialog open={certificate !== null} onOpenChange={(open, details) => { if (!open && details.reason === 'escape-key') answerCertificate(false); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{certificate?.changed ? '服务器证书已改变' : '确认 RDP 服务器身份'}</AlertDialogTitle>
            <AlertDialogDescription>{certificate?.changed ? '证书指纹与此前保存的记录不同，请先通过独立渠道核实。' : '请核对以下 SHA-256 证书指纹。确认前不会发送 RDP 凭据。'}</AlertDialogDescription>
          </AlertDialogHeader>
          <div className="flex flex-col gap-2 text-xs text-muted-foreground"><span>{connection.host}:{connection.port}</span><code className="block rounded-md border bg-muted p-3 font-mono text-xs leading-relaxed break-all text-foreground select-all">{certificate?.fingerprint}</code></div>
          <AlertDialogFooter>
            <Button variant="outline" onClick={() => answerCertificate(false)}>拒绝连接</Button>
            <Button variant={certificate?.changed ? 'destructive' : 'default'} onClick={() => answerCertificate(true)}>{certificate?.changed ? '确认变更并继续' : '信任并继续'}</Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}

function phaseLabel(phase: Phase): string {
  return { ready: '待连接', connecting: '连接中', certificate: '确认身份', connected: '已连接', reconnecting: '重连中', closed: '已断开', error: '连接失败' }[phase];
}
