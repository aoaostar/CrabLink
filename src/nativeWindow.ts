import { getCurrentWindow } from '@tauri-apps/api/window';

const windowHandles = new Map<string, ReturnType<typeof getCurrentWindow>>();

/**
 * Returns a stable Window handle per window label. `getCurrentWindow()` constructs a
 * new instance on every call, which would otherwise break useEffect/useCallback deps
 * and cause cross-window listeners to tear down and re-subscribe on every render.
 */
export function currentNativeWindow(): ReturnType<typeof getCurrentWindow> | null {
  const internals = (window as unknown as { __TAURI_INTERNALS__?: { metadata?: unknown } }).__TAURI_INTERNALS__;
  if (!internals?.metadata) return null;
  const win = getCurrentWindow();
  const existing = windowHandles.get(win.label);
  if (existing) return existing;
  windowHandles.set(win.label, win);
  return win;
}

/**
 * Reveals the hidden main window only after React committed the first UI tree.
 * Uses a short timer instead of requestAnimationFrame because rAF can be paused
 * for hidden native windows in WebView2.
 */
export function revealMainWindowAfterMount(): (() => void) | undefined {
  const win = currentNativeWindow();
  if (!win || win.label !== 'main') return undefined;
  const timer = window.setTimeout(() => {
    void win.show().then(() => win.setFocus()).catch(() => undefined);
  }, 50);
  return () => window.clearTimeout(timer);
}

/**
 * Reveals a hidden detached/tear-off window only after its first React tree and theme
 * classes are mounted. Tear-off preview windows stay unfocused and click-through so
 * they never steal focus, intercept mouse input, or block Escape on the source window.
 */
export function revealDetachedWindowAfterMount(tearoff = false): (() => void) | undefined {
  const win = currentNativeWindow();
  if (!win || win.label === 'main') return undefined;
  if (tearoff && typeof win.setIgnoreCursorEvents === 'function') {
    void win.setIgnoreCursorEvents(true).catch(() => undefined);
  }
  const timer = window.setTimeout(() => {
    void (async () => {
      if (tearoff && typeof win.setIgnoreCursorEvents === 'function') {
        await win.setIgnoreCursorEvents(true).catch(() => undefined);
      }
      await win.show();
      if (!tearoff) await win.setFocus();
    })().catch(() => undefined);
  }, 50);
  return () => window.clearTimeout(timer);
}
