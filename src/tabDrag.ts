import { LogicalSize } from '@tauri-apps/api/dpi';
import { PhysicalPosition, getAllWindows, type Window as TauriWindow } from '@tauri-apps/api/window';
import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type RefObject } from 'react';
import { notify } from '@/lib/notify';
import { releaseDragPreviewWindow, physicalCursorPoint, findTabDropTarget, setExternalDropHover } from './nativeDocking';
import { currentNativeWindow } from './nativeWindow';

export interface PointerTabItem {
  key: string;
  connectionId: string;
  sessionId?: string;
  label: string;
  width?: number;
  height?: number;
}

export interface TabDropOutcome {
  item: PointerTabItem;
  tempLabel: string | null;
  targetLabel: string | null;
  cancelled: boolean;
  tornOff: boolean;
  movedWindow: boolean;
  point: { x: number; y: number } | null;
}

interface PointerDragOptions {
  stripRef: RefObject<HTMLElement | null>;
  moveWindowOnDrag?: boolean;
  createTearOffWindow: (item: PointerTabItem, grabPhysical: { x: number; y: number }) => Promise<string>;
  onReorder: (activeKey: string, targetKey: string) => void;
  onDrop: (outcome: TabDropOutcome) => Promise<void> | void;
}

interface DragState {
  pointerId: number;
  captureTarget: HTMLElement;
  item: PointerTabItem;
  startX: number;
  startY: number;
  lastX: number;
  lastY: number;
  grabOffsetX: number;
  grabOffsetY: number;
  started: boolean;
  tornOff: boolean;
  finishing: boolean;
  previewToken: number;
  winX: number;
  winY: number;
  spawnPromise: Promise<string> | null;
  tempLabel: string | null;
  tempWindow: TauriWindow | null;
  lastTarget: string | null;
  externalHover: string | null;
  lastPoint: { x: number; y: number };
  dpr: number;
  positionBusy: boolean;
  lastHitTestAt: number;
}

const DRAG_THRESHOLD = 8;
const TEAR_OFF_VERTICAL_OFFSET = 28;
const TEAR_OFF_UPWARD_OFFSET = 12;
const HIT_TEST_INTERVAL_MS = 60;
let suppressClickUntil = 0;

/** Prevents the synthetic click fired on pointer release after a real drag from activating a tab. */
export function shouldSuppressTabClick(): boolean {
  return performance.now() < suppressClickUntil;
}

function computeFullWindowSize(item: PointerTabItem): { width: number; height: number } {
  const aspect = (item.height || 720) / (item.width || 1280);
  const width = Math.round(Math.min(1280, Math.max(960, item.width || 1280)));
  const height = Math.round(Math.min(900, Math.max(460, width * aspect + 36)));
  return { width, height };
}

function isOverStrip(x: number, y: number, rect: DOMRect | undefined): boolean {
  if (!rect) return false;
  return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
}

function isOutsideStripForTearOff(event: PointerEvent, rect: DOMRect | undefined, startY: number): boolean {
  if (!rect) return Math.abs(event.clientY - startY) > 48;
  const belowStrip = event.clientY > rect.bottom + TEAR_OFF_VERTICAL_OFFSET;
  // Dragging upward out of the title bar (clientY can go negative outside the window) tears off too.
  const aboveStrip = event.clientY < rect.top - TEAR_OFF_UPWARD_OFFSET;
  const outsideWindowSides = event.clientX < 0 || event.clientX > window.innerWidth;
  return belowStrip || aboveStrip || outsideWindowSides;
}

/**
 * Pointer-capture based session tab drag:
 * - Movement within the tab strip band reorders tabs.
 * - Dragging outside the strip band (down, up, or past window sides) tears the tab into a
 *   compact click-through preview chip that follows the cursor without covering targets.
 * - Dragging back onto the source tab strip cancels the tear-off immediately and destroys
 *   the preview chip; Escape cancels at any time without stopping the RDP session.
 * - Releasing over another window's tab strip merges directly into it; releasing on the
 *   desktop expands the chip in place and hands over the live session.
 */
export function useTabPointerDrag(options: PointerDragOptions) {
  const optionsRef = useRef(options);
  optionsRef.current = options;
  const stateRef = useRef<DragState | null>(null);
  const [draggingKey, setDraggingKey] = useState<string | null>(null);
  const moveWindowRef = useRef(options.moveWindowOnDrag);
  moveWindowRef.current = options.moveWindowOnDrag;

  const resolvePoint = useCallback(async (state: DragState): Promise<{ x: number; y: number }> => {
    const cursor = await physicalCursorPoint({ x: state.lastX, y: state.lastY });
    if (cursor) return cursor;
    return { x: state.lastX * state.dpr, y: state.lastY * state.dpr };
  }, []);

  const hitTestTarget = useCallback(async (state: DragState, point: { x: number; y: number }) => {
    const exclude = state.tempLabel ? [state.tempLabel] : [];
    const raw = await findTabDropTarget(point.x, point.y, exclude);
    if (state.finishing || stateRef.current !== state) return null;
    state.lastTarget = raw && raw !== currentNativeWindow()?.label ? raw : null;
    const hoverTarget = state.lastTarget;
    if (hoverTarget !== state.externalHover) {
      const previous = state.externalHover;
      state.externalHover = hoverTarget;
      if (previous) void setExternalDropHover(previous, false);
      if (hoverTarget) void setExternalDropHover(hoverTarget, true);
    }
    return raw;
  }, []);

  const discardPreview = useCallback((state: DragState) => {
    state.previewToken += 1;
    const token = state.previewToken;
    const knownLabel = state.tempLabel;
    const pending = state.spawnPromise;
    state.tempLabel = null;
    state.tempWindow = null;
    state.spawnPromise = null;
    if (knownLabel) void releaseDragPreviewWindow(knownLabel);
    if (!knownLabel && pending) {
      void pending.then((label) => {
        if (state.previewToken !== token || state.tempLabel !== label) void releaseDragPreviewWindow(label);
      }).catch(() => undefined);
    }
  }, []);

  const finishDrag = useCallback(async (cancelledByKeyboard = false) => {
    const state = stateRef.current;
    if (!state || state.finishing) return;
    state.finishing = true;
    try {
      if (state.externalHover) void setExternalDropHover(state.externalHover, false);
      state.externalHover = null;
      if (!state.started) return;
      suppressClickUntil = performance.now() + 150;

      const point = await resolvePoint(state).catch(() => state.lastPoint);

      let spawnFailed = false;
      if (state.spawnPromise) {
        try {
          const label = await Promise.race([
            state.spawnPromise,
            new Promise<string>((_, reject) => setTimeout(() => reject(new Error('timeout')), 5000)),
          ]);
          if (!state.tempLabel) state.tempLabel = label;
        } catch {
          spawnFailed = true;
          state.tempLabel = null;
        }
      }

      const selfLabel = currentNativeWindow()?.label ?? null;
      const stripRect = optionsRef.current.stripRef.current?.getBoundingClientRect();
      const selfStripReturn = !moveWindowRef.current && isOverStrip(state.lastX, state.lastY, stripRect);
      let rawTarget: string | null = null;
      if (!cancelledByKeyboard && !selfStripReturn) {
        const exclude = state.tempLabel ? [state.tempLabel] : [];
        try { rawTarget = await findTabDropTarget(point.x, point.y, exclude); } catch { rawTarget = null; }
      }
      if (rawTarget === selfLabel) rawTarget = null;

      const cancelled = cancelledByKeyboard || selfStripReturn || (state.tornOff && !moveWindowRef.current && spawnFailed);
      const targetLabel = cancelled ? null : rawTarget;
      const outcome: TabDropOutcome = {
        item: state.item,
        tempLabel: state.tempLabel,
        targetLabel,
        cancelled,
        tornOff: state.tornOff,
        movedWindow: Boolean(moveWindowRef.current && state.tornOff),
        point,
      };

      // Desktop drop: expand the compact preview chip in place into the full session window
      // before starting adoption, so the user never gets a huge window covering the drag.
      if (!cancelled && !targetLabel && state.tempWindow && !moveWindowRef.current) {
        const tempWindow = state.tempWindow;
        const finalSize = computeFullWindowSize(state.item);
        const winX = state.winX || Math.round(point.x - state.grabOffsetX * state.dpr);
        const winY = state.winY || Math.round(point.y - state.grabOffsetY * state.dpr);
        if (typeof tempWindow.setIgnoreCursorEvents === 'function') {
          await tempWindow.setIgnoreCursorEvents(false).catch(() => undefined);
        }
        await tempWindow.setSize(new LogicalSize(finalSize.width, finalSize.height)).catch(() => undefined);
        await tempWindow.setPosition(new PhysicalPosition(winX, winY)).catch(() => undefined);
      }

      await optionsRef.current.onDrop(outcome);
    } catch (error) {
      notify.error(error instanceof Error ? error.message : '拖动会话标签失败');
    } finally {
      stateRef.current = null;
      setDraggingKey(null);
    }
  }, [resolvePoint]);

  useEffect(() => {
    const onMove = (event: PointerEvent) => {
      const state = stateRef.current;
      if (!state || state.finishing || event.pointerId !== state.pointerId) return;
      // Browsers report pointerType ('mouse'/'pen') and buttons; if the button was released
      // outside without delivering pointerup, finalize instead of leaving a stuck preview.
      if (event.buttons === 0 && event.pointerType !== '') {
        state.lastX = event.clientX;
        state.lastY = event.clientY;
        void finishDrag(false);
        return;
      }
      state.lastX = event.clientX;
      state.lastY = event.clientY;
      const dx = event.clientX - state.startX;
      const dy = event.clientY - state.startY;

      if (!state.started) {
        if (Math.hypot(dx, dy) < DRAG_THRESHOLD) return;
        state.started = true;
        // Capture only after crossing drag threshold so normal clicks keep their native target.
        try { state.captureTarget.setPointerCapture(state.pointerId); } catch { /* synthetic events */ }
        setDraggingKey(state.item.key);
      }

      const strip = optionsRef.current.stripRef.current;
      const stripRect = strip?.getBoundingClientRect();
      if (state.tornOff) {
        // Re-entering the source tab strip restores tab mode and removes the preview chip.
        if (isOverStrip(event.clientX, event.clientY, stripRect)) {
          state.tornOff = false;
          if (!moveWindowRef.current) discardPreview(state);
        }
      } else if (isOutsideStripForTearOff(event, stripRect, state.startY)) {
        state.tornOff = true;
      }

      if (!state.tornOff) {
        if (strip) {
          const nodes = Array.from(strip.querySelectorAll<HTMLElement>('[data-tab-key]'));
          for (const node of nodes) {
            const key = node.dataset.tabKey;
            if (!key || key === state.item.key) continue;
            const rect = node.getBoundingClientRect();
            if (rect.width <= 0) continue;
            const midpoint = rect.left + rect.width / 2;
            const rectIndex = nodes.indexOf(node);
            const itemIndex = nodes.findIndex((candidate) => candidate.dataset.tabKey === state.item.key);
            if ((itemIndex < rectIndex && event.clientX > midpoint) || (itemIndex > rectIndex && event.clientX < midpoint)) {
              optionsRef.current.onReorder(state.item.key, key);
              break;
            }
          }
        }
        return;
      }

      // Show/reposition the pre-warmed pool chip immediately in ONE backend call (no cursorPosition
      // pre-roundtrip, no WebView2 cold start). Rust positions it relative to the live cursor.
      if (!moveWindowRef.current && !state.spawnPromise) {
        const token = state.previewToken;
        const grabX = Math.round(Math.min(state.grabOffsetX, 24) * state.dpr);
        const grabY = Math.round(Math.min(state.grabOffsetY, 16) * state.dpr);
        const create = optionsRef.current.createTearOffWindow;
        const spawn = create(state.item, { x: grabX, y: grabY }).then(async (label) => {
          if (stateRef.current !== state || state.previewToken !== token || !state.tornOff || state.finishing) {
            await releaseDragPreviewWindow(label);
            return label;
          }
          state.tempLabel = label;
          state.tempWindow = await findNativeWindowByLabel(label).catch(() => null);
          return label;
        }).catch((error) => {
          if (state.spawnPromise === spawn) state.spawnPromise = null;
          notify.error(error instanceof Error ? error.message : '无法显示拖拽预览');
          throw error;
        });
        spawn.catch(() => undefined);
        state.spawnPromise = spawn;
      }
    };

    const onUp = (event: PointerEvent) => {
      const state = stateRef.current;
      if (!state || event.pointerId !== state.pointerId) return;
      state.lastX = event.clientX;
      state.lastY = event.clientY;
      void finishDrag(false);
    };

    const onCancel = (event: PointerEvent) => {
      if (stateRef.current && event.pointerId === stateRef.current.pointerId) void finishDrag(true);
    };
    const onLostCapture = (event: PointerEvent) => {
      const state = stateRef.current;
      if (!state || state.finishing || !state.started || event.pointerId !== state.pointerId) return;
      void finishDrag(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && stateRef.current?.started) {
        event.preventDefault();
        void finishDrag(true);
      }
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
    window.addEventListener('lostpointercapture', onLostCapture);
    window.addEventListener('keydown', onKeyDown, true);
    // Intentionally do NOT cancel on window 'blur': native window show/activation churn on Windows
    // can blur the source mid-drag, and focus stays on the source thanks to unfocused click-through previews.

    const interval = window.setInterval(() => {
      const state = stateRef.current;
      if (!state || !state.tornOff || state.finishing || state.positionBusy) return;
      state.positionBusy = true;
      void (async () => {
        try {
          const point = await resolvePoint(state);
          if (stateRef.current !== state || state.finishing || !state.tornOff) return;
          state.lastPoint = point;
          const winX = Math.round(point.x - state.grabOffsetX * state.dpr);
          const winY = Math.round(point.y - state.grabOffsetY * state.dpr);
          state.winX = winX;
          state.winY = winY;
          if (moveWindowRef.current) {
            const nativeWindow = currentNativeWindow();
            if (nativeWindow) await nativeWindow.setPosition(new PhysicalPosition(winX, winY));
          } else {
            if (!state.tempWindow && state.tempLabel) {
              state.tempWindow = await findNativeWindowByLabel(state.tempLabel).catch(() => null);
            }
            if (state.tempWindow && !state.finishing) {
              await state.tempWindow.setPosition(new PhysicalPosition(winX, winY));
            }
          }
          // Hit testing is serialized after positioning and throttled, avoiding IPC storms on the hot path.
          if (stateRef.current === state && !state.finishing && performance.now() - state.lastHitTestAt > HIT_TEST_INTERVAL_MS) {
            state.lastHitTestAt = performance.now();
            await hitTestTarget(state, point);
          }
        } catch { /* ignore transient position failures while window spawns */ }
        finally { state.positionBusy = false; }
      })();
    }, 16);

    return () => {
      window.clearInterval(interval);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
      window.removeEventListener('lostpointercapture', onLostCapture);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [discardPreview, finishDrag, hitTestTarget, resolvePoint]);

  const onTabPointerDown = useCallback((event: ReactPointerEvent<HTMLElement>, item: PointerTabItem) => {
    if (event.button !== 0 || stateRef.current?.started) return;
    const target = event.target as HTMLElement;
    const button = target.closest('button');
    if (button && button.dataset.tabDragHandle !== 'true') return;
    const rect = event.currentTarget.getBoundingClientRect();
    const stripRect = optionsRef.current.stripRef.current?.getBoundingClientRect();
    const state: DragState = {
      pointerId: event.pointerId,
      captureTarget: event.currentTarget,
      item,
      startX: event.clientX,
      startY: event.clientY,
      lastX: event.clientX,
      lastY: event.clientY,
      grabOffsetX: Math.min(Math.max(event.clientX - rect.left, 16), 320),
      grabOffsetY: Math.min(Math.max(event.clientY - (stripRect?.top ?? rect.top), 8), 30),
      started: false,
      tornOff: false,
      finishing: false,
      previewToken: 0,
      winX: 0,
      winY: 0,
      spawnPromise: null,
      tempLabel: null,
      tempWindow: null,
      lastTarget: null,
      externalHover: null,
      lastPoint: { x: event.clientX, y: event.clientY },
      dpr: window.devicePixelRatio || 1,
      positionBusy: false,
      lastHitTestAt: 0,
    };
    stateRef.current = state;
    // Do not setPointerCapture on press: capture is deferred until movement exceeds threshold.
  }, []);

  return { draggingKey, onTabPointerDown };
}

async function findNativeWindowByLabel(label: string): Promise<TauriWindow | null> {
  const all = await getAllWindows();
  return all.find((item) => item.label === label) ?? null;
}
