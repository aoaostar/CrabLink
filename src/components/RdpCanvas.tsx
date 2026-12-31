import { forwardRef, useEffect, useImperativeHandle, useRef } from 'react';
import { scancodeFor, shouldUseUnicode } from '../rdp/keys';
import { clamp, decodeFrame, encodeInput, paintFrame } from '../rdp/protocol';

export type ScaleMode = 'fit' | 'real' | 'full';
export interface RdpCanvasHandle {
  accept: (data: ArrayBuffer) => void;
  focus: () => void;
  release: () => void;
  snapshot: () => Promise<Blob | null>;
  fullscreen: () => Promise<void>;
}

interface Props {
  active: boolean;
  mode: ScaleMode;
  autoResize: boolean;
  send: (data: string | ArrayBuffer) => boolean;
  onResolution: (width: number, height: number) => void;
  onFrame: (bytes: number) => void;
  onInputError: (message: string) => void;
}

const RdpCanvas = forwardRef<RdpCanvasHandle, Props>(function RdpCanvas({ active, mode, autoResize, send, onResolution, onFrame, onInputError }, forwardedRef) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const latestPointer = useRef<{ x: number; y: number } | null>(null);
  const pointerFrame = useRef<number | null>(null);
  const resizeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastResize = useRef<{ width: number; height: number; scale: number } | null>(null);
  const reconcileTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reconcileAttempts = useRef(0);
  const desktopSize = useRef<{ width: number; height: number } | null>(null);
  const autoResizeRef = useRef(autoResize);
  const unicodeKeys = useRef(new Map<string, boolean>());
  const activeRef = useRef(active);
  const sendRef = useRef(send);
  activeRef.current = active;
  sendRef.current = send;
  autoResizeRef.current = autoResize;
  const MAX_RECONCILE_ATTEMPTS = 12;

  // Windows ignores a display resize that arrives while the remote session is still on the
  // logon screen, and the request is de-duplicated afterwards. Re-send the pending target a
  // bounded number of times whenever the server reports a desktop size that differs from it.
  const scheduleReconcile = () => {
    if (reconcileTimer.current) clearTimeout(reconcileTimer.current);
    reconcileTimer.current = setTimeout(() => {
      reconcileTimer.current = null;
      const target = lastResize.current;
      const current = desktopSize.current;
      if (!target || !activeRef.current || !autoResizeRef.current) return;
      if (current?.width === target.width && current.height === target.height) { reconcileAttempts.current = 0; return; }
      if (reconcileAttempts.current >= MAX_RECONCILE_ATTEMPTS) return;
      reconcileAttempts.current += 1;
      sendRef.current(JSON.stringify({ type: 'resize', width: target.width, height: target.height, scale_factor: target.scale }));
      scheduleReconcile();
    }, 1000);
  };

  const release = () => {
    unicodeKeys.current.clear();
    if (activeRef.current) sendRef.current(encodeInput('release'));
  };

  useImperativeHandle(forwardedRef, () => ({
    accept(data) {
      const canvas = canvasRef.current;
      if (!canvas) return;
      try {
        const frame = decodeFrame(data);
        if (paintFrame(canvas, frame)) canvas.dataset.resized = 'true';
        const previousSize = desktopSize.current;
        desktopSize.current = { width: frame.desktopWidth, height: frame.desktopHeight };
        if (previousSize?.width !== frame.desktopWidth || previousSize.height !== frame.desktopHeight) {
          const target = lastResize.current;
          if (target && (target.width !== frame.desktopWidth || target.height !== frame.desktopHeight) && reconcileAttempts.current < MAX_RECONCILE_ATTEMPTS && !reconcileTimer.current) scheduleReconcile();
          else if (target && target.width === frame.desktopWidth && target.height === frame.desktopHeight) reconcileAttempts.current = 0;
        }
        onResolution(frame.desktopWidth, frame.desktopHeight);
        onFrame(data.byteLength);
      } catch (error) {
        onInputError(error instanceof Error ? error.message : '无效的画面帧');
      }
    },
    focus: () => inputRef.current?.focus({ preventScroll: true }),
    release,
    snapshot: () => new Promise((resolve) => {
      const canvas = canvasRef.current;
      if (!canvas) resolve(null); else canvas.toBlob(resolve, 'image/png');
    }),
    fullscreen: async () => {
      const container = containerRef.current;
      if (!container) return;
      if (document.fullscreenElement) await document.exitFullscreen(); else await container.requestFullscreen();
    },
  }));

  useEffect(() => {
    if (active) inputRef.current?.focus({ preventScroll: true });
  }, [active]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container || !active || !autoResize) return;
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry || entry.contentRect.width < 200 || entry.contentRect.height < 200) return;
      if (resizeTimer.current) clearTimeout(resizeTimer.current);
      resizeTimer.current = setTimeout(() => {
        if (!activeRef.current) return;
        // The device pixel ratio is fractional (1.25, 1.5, …) and must never be rounded:
        // the server honours physical pixels + matching DPI, which keeps text crisp.
        const ratio = Math.min(5, Math.max(1, window.devicePixelRatio || 1));
        const width = clamp(Math.floor(entry.contentRect.width * ratio / 2) * 2, 200, 4096);
        const height = clamp(Math.floor(entry.contentRect.height * ratio / 2) * 2, 200, 4096);
        const scale = clamp(Math.round(ratio * 100), 100, 500);
        const previous = lastResize.current;
        if (previous?.width === width && previous.height === height && previous.scale === scale) return;
        if (sendRef.current(JSON.stringify({ type: 'resize', width, height, scale_factor: scale }))) {
          lastResize.current = { width, height, scale };
          reconcileAttempts.current = 0;
        }
      }, 250);
    });
    observer.observe(container);
    return () => { observer.disconnect(); if (resizeTimer.current) clearTimeout(resizeTimer.current); };
  }, [active, autoResize]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const wheel = (event: WheelEvent) => {
      if (!activeRef.current) return;
      event.preventDefault();
      const horizontal = Math.abs(event.deltaX) > Math.abs(event.deltaY);
      const raw = horizontal ? event.deltaX : event.deltaY;
      const multiplier = event.deltaMode === 1 ? 100 : event.deltaMode === 2 ? canvas.clientHeight : 1;
      const amount = clamp(-raw * multiplier, -32768, 32767);
      if (amount !== 0) sendRef.current(encodeInput('wheel', { amount, vertical: !horizontal }));
    };
    canvas.addEventListener('wheel', wheel, { passive: false });
    return () => canvas.removeEventListener('wheel', wheel);
  }, []);

  useEffect(() => () => {
    release();
    if (pointerFrame.current !== null) cancelAnimationFrame(pointerFrame.current);
    if (reconcileTimer.current) clearTimeout(reconcileTimer.current);
  }, []);

  const point = (event: React.PointerEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current!;
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return { x: 0, y: 0 };
    return {
      x: clamp((event.clientX - rect.left) * canvas.width / rect.width, 0, canvas.width - 1),
      y: clamp((event.clientY - rect.top) * canvas.height / rect.height, 0, canvas.height - 1),
    };
  };

  const flushPointer = () => {
    pointerFrame.current = null;
    if (latestPointer.current && activeRef.current) sendRef.current(encodeInput('mousemove', latestPointer.current));
  };

  return (
    <div ref={containerRef} className={`rdp-canvas-container mode-${mode}`} onBlur={release} onClick={() => inputRef.current?.focus({ preventScroll: true })} role="application" aria-label="桌面远程画面与输入区域">
      <canvas
        ref={canvasRef}
        className="rdp-canvas"
        onContextMenu={(event) => event.preventDefault()}
        onPointerMove={(event) => {
          if (!active) return;
          latestPointer.current = point(event);
          if (pointerFrame.current === null) pointerFrame.current = requestAnimationFrame(flushPointer);
        }}
        onPointerDown={(event) => {
          if (!active) return;
          event.preventDefault();
          inputRef.current?.focus({ preventScroll: true });
          event.currentTarget.setPointerCapture(event.pointerId);
          const position = point(event);
          send(encodeInput('mousemove', position));
          send(encodeInput('mousedown', { ...position, button: event.button }));
        }}
        onPointerUp={(event) => {
          if (!active) return;
          const position = point(event);
          send(encodeInput('mouseup', { ...position, button: event.button }));
          if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
        }}
        onPointerCancel={release}
      />
      <input
        ref={inputRef}
        className="rdp-input-capture"
        aria-label="桌面键盘和中文输入法"
        autoCapitalize="off"
        autoComplete="off"
        autoCorrect="off"
        spellCheck={false}
        onChange={(event) => { event.currentTarget.value = ''; }}
        onKeyDown={(event) => {
          if (!active || event.nativeEvent.isComposing) return;
          // 本地快捷键（新建/关闭/切换标签）不转发到远端，交给窗口级处理器。
          if ((event.ctrlKey || event.metaKey) && ['KeyT', 'KeyW', 'Tab'].includes(event.code)) return;
          event.preventDefault();
          const unicode = shouldUseUnicode(event.key, event.ctrlKey, event.altKey, event.metaKey);
          unicodeKeys.current.set(event.code, unicode);
          const key = scancodeFor(event.code);
          if (unicode) send(encodeInput('unicode-down', { code: event.key.codePointAt(0) }));
          else if (key) send(encodeInput('keydown', key));
        }}
        onKeyUp={(event) => {
          if (!active || event.nativeEvent.isComposing) return;
          event.preventDefault();
          const unicode = unicodeKeys.current.get(event.code)
            ?? shouldUseUnicode(event.key, event.ctrlKey, event.altKey, event.metaKey);
          unicodeKeys.current.delete(event.code);
          const key = scancodeFor(event.code);
          if (unicode) send(encodeInput('unicode-up', { code: event.key.codePointAt(0) }));
          else if (key) send(encodeInput('keyup', key));
        }}
        onCompositionEnd={(event) => {
          if (!active) return;
          for (const character of Array.from(event.data)) {
            const code = character.codePointAt(0);
            send(encodeInput('unicode-down', { code }));
            send(encodeInput('unicode-up', { code }));
          }
          event.currentTarget.value = '';
        }}
      />
    </div>
  );
});

export default RdpCanvas;
