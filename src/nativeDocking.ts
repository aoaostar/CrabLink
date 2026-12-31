import { invoke } from '@tauri-apps/api/core';
import { emitTo, listen } from '@tauri-apps/api/event';
import { cursorPosition, getAllWindows, type Window as TauriWindow } from '@tauri-apps/api/window';
import { currentNativeWindow } from './nativeWindow';

export interface ReattachPayload {
  connectionId: string;
  sourceLabel: string;
  sourceTabKey?: string;
  sessionId?: string;
}

export interface MergedPayload {
  tabKey?: string;
}

export interface AdoptSessionPayload {
  connectionId: string;
  sessionId?: string;
  sourceLabel: string;
  handoffId?: string;
  targetLabel?: string;
}

export interface AdoptAckPayload {
  label: string;
  handoffId: string;
}

export interface AdoptReadyPayload {
  label: string;
}

export interface OpenSessionTabPayload {
  connectionId: string;
  requestId?: string;
}

/** Fixed label for the single shared session window that hosts multiple RDP connections as tabs. */
export const SESSION_HOST_LABEL = 'rdp-session-host';
const OPEN_SESSION_TAB_EVENT = 'rdp:open-session-tab';

const REATTACH_EVENT = 'rdp:reattach';
const ATTACH_TAB_EVENT = 'rdp:attach-tab';
const MERGED_EVENT = 'rdp:merged';
const ADOPT_EVENT = 'rdp:adopt-session';
const ADOPT_ACK_EVENT = 'rdp:adopt-ack';
const ADOPT_READY_EVENT = 'rdp:adopt-ready';
const DROP_HOVER_EVENT = 'rdp:tab-drop-hover';
// Top integrated tab bar is 36px tall (h-9); give generous forgiveness for drop aiming.
const TAB_STRIP_HEIGHT = 64;
const TAB_STRIP_TOP_MARGIN = 8;

function mergePayload(connectionId: string, sourceLabel: string, sourceTabKey?: string, sessionId?: string): ReattachPayload {
  return {
    connectionId,
    sourceLabel,
    ...(sourceTabKey ? { sourceTabKey } : {}),
    ...(sessionId ? { sessionId } : {}),
  };
}

async function safeCall(action: (() => Promise<unknown>) | undefined): Promise<void> {
  if (!action) return;
  try { await action(); } catch { /* window may already be closing */ }
}

async function bringWindowToFront(label: string, known?: TauriWindow): Promise<void> {
  let target = known;
  if (!target) {
    try { target = (await getAllWindows()).find((item) => item.label === label); } catch { return; }
  }
  if (!target) return;
  await safeCall(() => target.show());
  await safeCall(() => target.unminimize());
  await safeCall(() => target.setFocus());
}

export async function focusCurrentNativeWindow(): Promise<void> {
  const nativeWindow = currentNativeWindow();
  if (!nativeWindow) return;
  await safeCall(() => nativeWindow.show());
  await safeCall(() => nativeWindow.unminimize());
  await safeCall(() => nativeWindow.setFocus());
}

export async function closeWindowByLabel(label: string): Promise<void> {
  try {
    const target = (await getAllWindows()).find((item) => item.label === label);
    if (!target) return;
    // Programmatic teardown must not depend on a CloseRequested JS round-trip.
    if (typeof target.destroy === 'function') await safeCall(() => target.destroy());
    else await safeCall(() => target.close());
  } catch { /* already closed */ }
}

/**
 * Positions and reveals (or merely pre-warms when show=false) the shared standby drag chip
 * in one IPC round-trip. Rust places it using the native physical cursor position immediately.
 */
export function acquireDragChipWindow(text: string, grabX: number, grabY: number, show = true): Promise<string> {
  return invoke<string>('acquire_drag_chip', { text, grabX, grabY, show });
}

/**
 * Returns an un-adopted pool chip to the hidden standby pool without destroying its WebView2
 * runtime. Non-pool labels (legacy or already closed) fall back to normal window teardown.
 */
export async function releaseDragPreviewWindow(label: string): Promise<void> {
  if (!label.startsWith('rdp-chip-')) {
    await closeWindowByLabel(label);
    return;
  }
  try {
    await invoke('release_drag_chip', { label });
  } catch { /* window may already be gone */ }
}

export async function sendTabToWindow(targetLabel: string, connectionId: string, sourceTabKey?: string, sessionId?: string): Promise<void> {
  const nativeWindow = currentNativeWindow();
  if (!nativeWindow || targetLabel === nativeWindow.label) return;
  const payload = mergePayload(connectionId, nativeWindow.label, sourceTabKey, sessionId);
  if (targetLabel === 'main') await emitTo('main', REATTACH_EVENT, payload);
  else await emitTo(targetLabel, ATTACH_TAB_EVENT, payload);
  await bringWindowToFront(targetLabel);
}

export async function requestReattach(connectionId: string, sourceTabKey?: string, sessionId?: string): Promise<void> {
  const nativeWindow = currentNativeWindow();
  if (!nativeWindow) return;
  let windows: TauriWindow[] = [];
  try { windows = await getAllWindows(); } catch { windows = []; }
  const others = windows.filter((item) => item.label !== nativeWindow.label);
  if (others.some((item) => item.label === 'main')) {
    await sendTabToWindow('main', connectionId, sourceTabKey, sessionId);
    return;
  }
  const detachedTarget = others.find((item) => item.label.startsWith('rdp-') && !item.label.startsWith('rdp-chip-'));
  if (detachedTarget) {
    await sendTabToWindow(detachedTarget.label, connectionId, sourceTabKey, sessionId);
    return;
  }
  if (windows.length === 0) {
    await sendTabToWindow('main', connectionId, sourceTabKey, sessionId);
    return;
  }
  throw new Error('当前没有其他可合并的会话窗口');
}

export function onReattachRequested(handler: (payload: ReattachPayload) => void): Promise<() => void> {
  const nativeWindow = currentNativeWindow();
  if (!nativeWindow) return Promise.resolve(() => undefined);
  return listen<ReattachPayload>(REATTACH_EVENT, (event) => handler(event.payload), { target: nativeWindow.label });
}

export function onAttachTabRequested(handler: (payload: ReattachPayload) => void): Promise<() => void> {
  const nativeWindow = currentNativeWindow();
  if (!nativeWindow) return Promise.resolve(() => undefined);
  return listen<ReattachPayload>(ATTACH_TAB_EVENT, (event) => handler(event.payload), { target: nativeWindow.label });
}

export async function findSessionHostWindow(): Promise<TauriWindow | null> {
  try {
    const windows = await getAllWindows();
    return windows.find((item) => item.label === SESSION_HOST_LABEL) ?? null;
  } catch {
    return null;
  }
}

/**
 * Delivers a connection to the shared independent session window when one is already open,
 * then brings it to front. Returns false when no session window exists yet so the caller
 * can create the single shared session host.
 */
export async function openInExistingSessionHost(connectionId: string, requestId: string = crypto.randomUUID()): Promise<boolean> {
  const existing = await findSessionHostWindow();
  if (!existing) return false;
  const payload: OpenSessionTabPayload = { connectionId, requestId };
  await emitTo(SESSION_HOST_LABEL, OPEN_SESSION_TAB_EVENT, payload);
  await bringWindowToFront(SESSION_HOST_LABEL, existing);
  // Cover the WebView boot window of a freshly created session host; receiver dedupes by requestId.
  for (const delay of [250, 600, 1200]) {
    setTimeout(() => { void emitTo(SESSION_HOST_LABEL, OPEN_SESSION_TAB_EVENT, payload).catch(() => undefined); }, delay);
  }
  return true;
}

export function onOpenSessionTabRequested(handler: (payload: OpenSessionTabPayload) => void): Promise<() => void> {
  const nativeWindow = currentNativeWindow();
  if (!nativeWindow) return Promise.resolve(() => undefined);
  return listen<OpenSessionTabPayload>(OPEN_SESSION_TAB_EVENT, (event) => {
    if (event.payload?.connectionId) {
      const { connectionId, requestId } = event.payload;
      handler(requestId ? { connectionId, requestId } : { connectionId });
    }
  }, { target: nativeWindow.label });
}

export async function notifyReattachCompleted(sourceLabel: string, sourceTabKey?: string): Promise<void> {
  await emitTo(sourceLabel, MERGED_EVENT, sourceTabKey ? { tabKey: sourceTabKey } : {});
}

export function onReattachCompleted(handler: (payload: MergedPayload) => void): Promise<() => void> {
  const nativeWindow = currentNativeWindow();
  if (!nativeWindow) return Promise.resolve(() => undefined);
  return listen<MergedPayload>(MERGED_EVENT, (event) => handler(event.payload ?? {}), { target: nativeWindow.label });
}

export async function notifyAdoptSession(targetLabel: string, connectionId: string, sessionId?: string, handoffId?: string): Promise<void> {
  const nativeWindow = currentNativeWindow();
  if (!nativeWindow) return;
  await emitTo(targetLabel, ADOPT_EVENT, {
    connectionId,
    sourceLabel: nativeWindow.label,
    targetLabel,
    ...(sessionId ? { sessionId } : {}),
    ...(handoffId ? { handoffId } : {}),
  });
}

export function onAdoptSessionRequested(handler: (payload: AdoptSessionPayload) => void): Promise<() => void> {
  const nativeWindow = currentNativeWindow();
  if (!nativeWindow) return Promise.resolve(() => undefined);
  return listen<AdoptSessionPayload>(ADOPT_EVENT, (event) => handler(event.payload), { target: nativeWindow.label });
}

export async function notifyAdoptAck(sourceLabel: string, handoffId: string): Promise<void> {
  const nativeWindow = currentNativeWindow();
  if (!nativeWindow || !handoffId) return;
  await emitTo(sourceLabel, ADOPT_ACK_EVENT, { label: nativeWindow.label, handoffId });
}

export function onAdoptAckRequested(handler: (payload: AdoptAckPayload) => void): Promise<() => void> {
  const nativeWindow = currentNativeWindow();
  if (!nativeWindow) return Promise.resolve(() => undefined);
  return listen<AdoptAckPayload>(ADOPT_ACK_EVENT, (event) => handler(event.payload), { target: nativeWindow.label });
}

/** Announces to every other window that this window's adopt listener is ready. */
export async function notifyAdoptReady(): Promise<void> {
  const nativeWindow = currentNativeWindow();
  if (!nativeWindow) return;
  let windows: TauriWindow[] = [];
  try { windows = await getAllWindows(); } catch { return; }
  await Promise.all(windows
    .filter((item) => item.label !== nativeWindow.label)
    .map((item) => emitTo(item.label, ADOPT_READY_EVENT, { label: nativeWindow.label }).catch(() => undefined)));
}

export function onAdoptReadyRequested(handler: (payload: AdoptReadyPayload) => void): Promise<() => void> {
  const nativeWindow = currentNativeWindow();
  if (!nativeWindow) return Promise.resolve(() => undefined);
  return listen<AdoptReadyPayload>(ADOPT_READY_EVENT, (event) => handler(event.payload), { target: nativeWindow.label });
}

export function onTabDropHoverChange(handler: (active: boolean) => void): Promise<() => void> {
  const nativeWindow = currentNativeWindow();
  if (!nativeWindow) return Promise.resolve(() => undefined);
  return listen<{ active: boolean }>(DROP_HOVER_EVENT, (event) => handler(Boolean(event.payload?.active)), { target: nativeWindow.label });
}

export async function setExternalDropHover(targetLabel: string | null, active: boolean): Promise<void> {
  const selfLabel = currentNativeWindow()?.label;
  if (!targetLabel || targetLabel === selfLabel) return;
  try { await emitTo(targetLabel, DROP_HOVER_EVENT, { active }); } catch { /* target may have closed */ }
}

async function inWindowTabStrip(window: TauriWindow, physicalX: number, physicalY: number): Promise<boolean> {
  const [position, size, scale] = await Promise.all([
    window.outerPosition(), window.outerSize(), window.scaleFactor(),
  ]);
  if (!Number.isFinite(scale) || scale <= 0) return false;
  const left = position.x;
  const top = position.y;
  const width = size.width;
  const height = size.height;
  const stripHeight = Math.min(height, TAB_STRIP_HEIGHT * scale);
  const topMargin = TAB_STRIP_TOP_MARGIN * scale;
  return physicalX >= left && physicalX <= left + width
    && physicalY >= top - topMargin && physicalY <= top + stripHeight;
}

async function inWindowMergeZone(window: TauriWindow, physicalX: number, physicalY: number): Promise<boolean> {
  const [position, size] = await Promise.all([window.outerPosition(), window.outerSize()]);
  const left = position.x;
  const top = position.y;
  return physicalX >= left && physicalX <= left + size.width
    && physicalY >= top && physicalY <= top + size.height;
}

async function isWindowDockCandidate(window: TauriWindow): Promise<boolean> {
  try {
    if (typeof window.isVisible === 'function' && !(await window.isVisible())) return false;
    if (typeof window.isMinimized === 'function' && (await window.isMinimized())) return false;
    return true;
  } catch {
    // Permission/query failures should fall back to geometric hit testing, not hide targets.
    return true;
  }
}

export async function dropPointFromClient(clientX: number, clientY: number): Promise<{ x: number; y: number } | null> {
  const nativeWindow = currentNativeWindow();
  if (!nativeWindow) return null;
  const [pos, scale] = await Promise.all([nativeWindow.outerPosition(), nativeWindow.scaleFactor()]);
  if (!Number.isFinite(scale) || scale <= 0) return null;
  return { x: pos.x / scale + clientX, y: pos.y / scale + clientY };
}

export async function currentLogicalWindowPoint(clientX: number, clientY: number): Promise<{ x: number; y: number }> {
  const point = await dropPointFromClient(clientX, clientY).catch(() => null);
  return point ?? { x: clientX, y: clientY };
}

export async function physicalCursorPoint(fallbackClient?: { x: number; y: number }): Promise<{ x: number; y: number } | null> {
  const nativeWindow = currentNativeWindow();
  if (!nativeWindow) {
    if (fallbackClient) return { ...fallbackClient };
    return null;
  }
  try {
    const cursor = await cursorPosition();
    return { x: cursor.x, y: cursor.y };
  } catch {
    if (fallbackClient) {
      const point = await dropPointFromClient(fallbackClient.x, fallbackClient.y).catch(() => null);
      if (point) return point;
    }
    return null;
  }
}

export async function findTabDropTarget(physicalX: number, physicalY: number, excludeLabels: readonly string[] = []): Promise<string | null> {
  const selfLabel = currentNativeWindow()?.label;
  if (!selfLabel) return null;
  try {
    const excluded = new Set<string>([selfLabel, ...excludeLabels]);
    const all = (await getAllWindows()).filter((item) => !excluded.has(item.label));
    const checks = await Promise.all(all.map(async (item) => ((await isWindowDockCandidate(item)) ? item : null)));
    const candidates = checks.filter((item): item is TauriWindow => item !== null);
    // Prefer the window whose tab strip is physically closest to the drop point (handles overlapping windows).
    const withOffset = await Promise.all(candidates.map(async (candidate) => {
      try {
        const pos = await candidate.outerPosition();
        return { candidate, offset: Math.hypot(physicalX - pos.x, physicalY - pos.y) };
      } catch {
        return { candidate, offset: Number.POSITIVE_INFINITY };
      }
    }));
    withOffset.sort((a, b) => a.offset - b.offset || (a.candidate.label === 'main' ? -1 : b.candidate.label === 'main' ? 1 : 0));
    // Whole visible window counts as a merge drop zone, matching the target's highlighted
    // tab strip so what is highlighted on hover is exactly where release merges.
    for (const { candidate } of withOffset) {
      try {
        if (await inWindowMergeZone(candidate, physicalX, physicalY)) return candidate.label;
      } catch { /* ignore windows disappearing mid-drop */ }
    }
    return null;
  } catch {
    return null;
  }
}

export async function isMainTabDropTarget(physicalX: number, physicalY: number): Promise<boolean> {
  if (!currentNativeWindow()) return false;
  try {
    const main = (await getAllWindows()).find((item) => item.label === 'main');
    if (!main) return false;
    return await inWindowTabStrip(main, physicalX, physicalY);
  } catch {
    return false;
  }
}
