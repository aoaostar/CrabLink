import { listen } from '@tauri-apps/api/event';
import { MonitorIcon } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  acquireDragChipWindow,
  notifyAdoptAck,
  onAdoptSessionRequested,
} from '../nativeDocking';
import { currentNativeWindow } from '../nativeWindow';
import DetachedSessionWindow from './DetachedSessionWindow';

interface AdoptedSession {
  connectionId: string;
  sessionId?: string;
  sourceLabel: string;
  handoffId: string;
}

/**
 * Ultra-lightweight drag preview chip served at ?chipPool=1:
 * - Stays hidden and pre-warmed in the pool; on drag start the backend moves and shows it
 *   immediately in one IPC round-trip (no WebView2 cold start, no RDP session mount).
 * - Updates its label via the rdp:chip-label event (or chipLabel query param on first boot).
 * - On desktop drop it is adopted in place into a real DetachedSessionWindow for the live
 *   session, restoring normal window chrome, input, taskbar presence and focus.
 */
export default function DragChipWindow() {
  const [chipText, setChipText] = useState(() => {
    const initial = new URLSearchParams(window.location.search).get('chipLabel');
    return initial || '会话标签';
  });
  const [adopted, setAdopted] = useState<AdoptedSession | null>(null);
  const adoptedRef = useRef<AdoptedSession | null>(null);
  const winLabelRef = useRef(currentNativeWindow()?.label ?? '');

  useLayoutEffect(() => {
    const dark = localStorage.getItem('crablink-desktop-theme') !== 'light';
    document.body.setAttribute('theme-mode', dark ? 'dark' : 'light');
    document.documentElement.classList.toggle('dark', dark);
  }, []);

  useEffect(() => {
    let disposed = false;
    let unlistenLabel: (() => void) | undefined;
    void listen<{ label: string; text: string }>('rdp:chip-label', (event) => {
      if (disposed || adoptedRef.current) return;
      if (event.payload?.label && event.payload.label !== winLabelRef.current) return;
      if (event.payload?.text) setChipText(event.payload.text);
    }).then((cleanup) => { if (disposed) cleanup(); else unlistenLabel = cleanup; }).catch(() => undefined);

    const unlistenAdoptPromise = onAdoptSessionRequested((payload) => {
      if (adoptedRef.current) {
        // Repeat ACK for duplicate retries of the handoff already adopted here.
        if (payload.handoffId && payload.handoffId === adoptedRef.current.handoffId) {
          void notifyAdoptAck(adoptedRef.current.sourceLabel, payload.handoffId).catch(() => undefined);
        }
        return;
      }
      const record: AdoptedSession = {
        connectionId: payload.connectionId,
        ...(payload.sessionId ? { sessionId: payload.sessionId } : {}),
        sourceLabel: payload.sourceLabel,
        handoffId: payload.handoffId || crypto.randomUUID(),
      };
      adoptedRef.current = record;
      // Clear chipPool=1 from the URL before ACKing: Rust uses this to distinguish an
      // idle pool chip from a window that has become a real session window.
      const nextUrl = new URL(window.location.href);
      nextUrl.search = '';
      nextUrl.searchParams.set('detached', record.connectionId);
      if (record.sessionId) nextUrl.searchParams.set('sessionId', record.sessionId);
      window.history.replaceState(null, '', nextUrl.toString());
      setAdopted(record);
    });

    return () => {
      disposed = true;
      unlistenLabel?.();
      void unlistenAdoptPromise.then((cleanup) => cleanup()).catch(() => undefined);
    };
  }, []);

  // Child <DetachedSessionWindow> effects run before this parent effect, so the real
  // session view is already committed and attaching when we restore chrome and ACK.
  useEffect(() => {
    if (!adopted) return;
    const win = currentNativeWindow();
    void (async () => {
      if (win) {
        await win.setIgnoreCursorEvents(false).catch(() => undefined);
        await win.setSkipTaskbar(false).catch(() => undefined);
        await win.setAlwaysOnTop(false).catch(() => undefined);
      }
      if (adopted.handoffId) {
        await notifyAdoptAck(adopted.sourceLabel, adopted.handoffId).catch(() => undefined);
      }
      // This window has left the pool (URL chipPool marker cleared): replenish a fresh
      // hidden standby chip in the background so the NEXT drag is also zero cold start.
      void acquireDragChipWindow('', 0, 0, false).catch(() => undefined);
      await win?.setFocus().catch(() => undefined);
    })();
  }, [adopted]);

  if (adopted) {
    return (
      <DetachedSessionWindow
        key={adopted.handoffId}
        id={adopted.connectionId}
        {...(adopted.sessionId ? { initialSessionId: adopted.sessionId } : {})}
      />
    );
  }

  return (
    <div className="flex size-full select-none items-center gap-2 overflow-hidden bg-card px-3 text-xs text-muted-foreground shadow-sm ring-1 ring-border ring-inset">
      <span className="flex size-4 shrink-0 items-center justify-center rounded-sm bg-primary text-primary-foreground">
        <MonitorIcon className="size-2.5" />
      </span>
      <span className="min-w-0 flex-1 truncate font-medium text-foreground">{chipText}</span>
      <span className="shrink-0 text-[11px]">松手拆出</span>
    </div>
  );
}
