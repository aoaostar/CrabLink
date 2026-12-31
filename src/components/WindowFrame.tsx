import { CopyIcon, FullscreenIcon, MinusIcon, PanelTopOpenIcon, PinIcon, ServerIcon, SquareIcon, XIcon } from 'lucide-react';
import { useCallback, useEffect, useRef, useState, type MouseEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { Separator } from '@/components/ui/separator';
import { currentNativeWindow } from '../nativeWindow';

export default function WindowFrame({ title, children, tab, rightActions, onClose, autoHideInFullscreen = true, showFullscreenButton = true }: {
  title: string;
  children: ReactNode;
  tab?: ReactNode;
  rightActions?: ReactNode;
  onClose?: () => void;
  autoHideInFullscreen?: boolean;
  showFullscreenButton?: boolean;
}) {
  const nativeWindow = currentNativeWindow();
  const [maximized, setMaximized] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [alwaysOnTop, setAlwaysOnTop] = useState(false);
  const [revealed, setRevealed] = useState(false);
  const dragPendingRef = useRef<{ x: number; y: number } | null>(null);
  const compact = Boolean(tab);

  useEffect(() => {
    if (!nativeWindow) return;
    let disposed = false;
    const sync = () => {
      const topPromise = typeof nativeWindow.isAlwaysOnTop === 'function' ? nativeWindow.isAlwaysOnTop().catch(() => false) : Promise.resolve(false);
      void Promise.all([nativeWindow.isMaximized(), nativeWindow.isFullscreen(), topPromise]).then(([max, full, top]) => {
        if (disposed) return;
        setMaximized(Boolean(max));
        setFullscreen(Boolean(full));
        setAlwaysOnTop(Boolean(top));
        if (!full) setRevealed(false);
      }).catch(() => undefined);
    };
    sync();
    const onResize = () => sync();
    window.addEventListener('resize', onResize);
    const unlistenPromise = nativeWindow.onResized(() => sync()).catch(() => () => undefined);
    return () => {
      disposed = true;
      window.removeEventListener('resize', onResize);
      void unlistenPromise.then((unlisten) => unlisten());
    };
  }, [nativeWindow]);

  useEffect(() => {
    const onFullscreenChange = () => {
      const domFull = Boolean(document.fullscreenElement);
      setFullscreen(domFull);
      if (!domFull) setRevealed(false);
    };
    document.addEventListener('fullscreenchange', onFullscreenChange);
    return () => document.removeEventListener('fullscreenchange', onFullscreenChange);
  }, []);

  const toggleFullscreen = useCallback(() => {
    if (document.fullscreenElement) {
      void document.exitFullscreen().catch(() => undefined);
      return;
    }
    if (!nativeWindow) return;
    void nativeWindow.isFullscreen().then((full) => nativeWindow.setFullscreen(!full)).then(() => {
      setRevealed(false);
      return nativeWindow.isFullscreen();
    }).then(setFullscreen).catch(() => undefined);
  }, [nativeWindow]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'F11') {
        event.preventDefault();
        toggleFullscreen();
      } else if (event.key === 'Escape' && !document.fullscreenElement && fullscreen && nativeWindow) {
        void nativeWindow.setFullscreen(false).then(() => { setFullscreen(false); setRevealed(false); }).catch(() => undefined);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [fullscreen, nativeWindow, toggleFullscreen]);

  const minimize = () => { if (nativeWindow) void nativeWindow.minimize().catch(() => undefined); };
  const maximize = () => {
    if (nativeWindow) void nativeWindow.toggleMaximize().then(() => nativeWindow.isMaximized()).then(setMaximized).catch(() => undefined);
  };
  const close = () => {
    onClose?.();
    if (nativeWindow) void nativeWindow.close().catch(() => undefined);
  };
  // Defer native startDragging until the pointer actually moves past 5px: calling startDragging
  // on mousedown enters the OS modal drag loop and swallows the follow-up double-click event.
  useEffect(() => {
    if (!nativeWindow) return;
    const clearPending = () => { dragPendingRef.current = null; };
    const onMove = (event: PointerEvent) => {
      const pending = dragPendingRef.current;
      if (!pending) return;
      if (Math.hypot(event.clientX - pending.x, event.clientY - pending.y) < 5) return;
      dragPendingRef.current = null;
      void nativeWindow.startDragging().catch(() => undefined);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', clearPending);
    window.addEventListener('pointercancel', clearPending);
    window.addEventListener('blur', clearPending);
    return () => {
      dragPendingRef.current = null;
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', clearPending);
      window.removeEventListener('pointercancel', clearPending);
      window.removeEventListener('blur', clearPending);
    };
  }, [nativeWindow]);

  const onHeaderPointerDown = (event: ReactPointerEvent<HTMLElement>) => {
    if (event.button !== 0 || (event.target as HTMLElement).closest('button, [data-native-drag="false"]')) return;
    dragPendingRef.current = { x: event.clientX, y: event.clientY };
  };
  const doubleClick = (event: MouseEvent<HTMLElement>) => {
    if (!(event.target as HTMLElement).closest('button, [data-native-drag="false"]')) {
      dragPendingRef.current = null;
      maximize();
    }
  };
  const togglePin = () => {
    if (!nativeWindow) return;
    const next = !alwaysOnTop;
    void nativeWindow.setAlwaysOnTop(next)
      .then(() => (typeof nativeWindow.isAlwaysOnTop === 'function' ? nativeWindow.isAlwaysOnTop().catch(() => next) : next))
      .then(setAlwaysOnTop)
      .catch(() => undefined);
  };

  const headerHidden = autoHideInFullscreen && fullscreen && !revealed;

  return (
    <div className="flex size-full flex-col overflow-hidden bg-background">
      {headerHidden && (
        <>
          <div data-testid="fullscreen-top-hotzone" className="fixed inset-x-0 top-0 z-40 h-1.5" onMouseEnter={() => setRevealed(true)} />
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label="显示会话标签栏"
            title="显示会话标签栏（Esc 退出全屏）"
            className="sr-only focus:not-sr-only focus:fixed focus:top-1 focus:left-1/2 focus:z-40 focus:-translate-x-1/2"
            onFocus={() => setRevealed(true)}
            onClick={() => setRevealed(true)}
          >
            <PanelTopOpenIcon />
          </Button>
        </>
      )}
      {!headerHidden && (
        <header
          className={compact
            ? `flex h-9 shrink-0 select-none items-center justify-between bg-muted/70 ${fullscreen ? 'absolute inset-x-0 top-0 z-50 border-b shadow-md' : 'relative border-b'}`
            : 'relative flex h-10 shrink-0 select-none items-center justify-between border-b bg-card'}
          onPointerDown={onHeaderPointerDown}
          onDoubleClick={doubleClick}
          onMouseLeave={() => { if (fullscreen) setRevealed(false); }}
        >
          <div className={`flex min-w-0 flex-1 items-center ${compact ? 'gap-1 pl-1.5' : 'gap-2 pl-3'}`}>
            {tab ? tab : (
              <>
                <span className="flex size-5 shrink-0 items-center justify-center rounded-md bg-primary text-primary-foreground"><ServerIcon className="size-3" /></span>
                <strong className="text-xs font-semibold tracking-tight">CrabLink</strong>
                <Separator orientation="vertical" className="mx-1 h-3.5" />
                <span className="truncate text-xs text-muted-foreground">{title}</span>
              </>
            )}
          </div>
          <div className="flex h-full shrink-0 items-center">
            {rightActions}
            <Button variant={alwaysOnTop ? 'secondary' : 'ghost'} className="h-full w-11 rounded-none" aria-label="窗口置顶" aria-pressed={alwaysOnTop} title={alwaysOnTop ? '取消窗口置顶' : '窗口置顶（保持在最前）'} onClick={togglePin}><PinIcon /></Button>
            {showFullscreenButton && (
              <Button variant={fullscreen ? 'secondary' : 'ghost'} className="h-full w-11 rounded-none" aria-label="窗口全屏" aria-pressed={fullscreen} title={fullscreen ? '退出全屏（Esc）' : '窗口全屏（F11）'} onClick={toggleFullscreen}><FullscreenIcon /></Button>
            )}
            <Button variant="ghost" className="h-full w-11 rounded-none" aria-label="最小化窗口" title="最小化" onClick={minimize}><MinusIcon /></Button>
            <Button variant="ghost" className="h-full w-11 rounded-none" aria-label="最大化或还原窗口" title={maximized ? '还原窗口' : '最大化'} onClick={maximize}>
              {maximized ? <CopyIcon className="size-3" /> : <SquareIcon className="size-3" />}
            </Button>
            <Button variant="ghost" className="h-full w-11 rounded-none hover:bg-destructive/15 hover:text-destructive" aria-label="关闭窗口" title="关闭" onClick={close}><XIcon /></Button>
          </div>
        </header>
      )}
      <div className="min-h-0 flex-1">{children}</div>
    </div>
  );
}
