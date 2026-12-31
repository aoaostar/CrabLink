export const THEME_STORAGE_KEY = 'crablink-desktop-theme';
export const THEME_TRANSITION_DURATION = 450;

interface ViewTransitionLike {
  ready: Promise<void>;
  skipTransition: () => void;
}

interface MouseEventLike {
  clientX: number;
  clientY: number;
  currentTarget?: EventTarget | null;
}

type DocumentWithViewTransition = Document & {
  startViewTransition?: (update: () => void | Promise<void>) => ViewTransitionLike;
};

/** Applies the theme to both selectors used by Tailwind and persists it. */
export function applyThemeToDom(dark: boolean): void {
  document.body.setAttribute('theme-mode', dark ? 'dark' : 'light');
  document.documentElement.classList.toggle('dark', dark);
  localStorage.setItem(THEME_STORAGE_KEY, dark ? 'dark' : 'light');
}

function prefersReducedMotion(): boolean {
  return typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function resolveOrigin(event: MouseEventLike): { x: number; y: number } {
  // Keyboard-triggered clicks report clientX/clientY as 0; use the button center in that case.
  if (event.clientX !== 0 || event.clientY !== 0) {
    return { x: event.clientX, y: event.clientY };
  }
  const target = event.currentTarget as Element | null;
  const rect = target && typeof target.getBoundingClientRect === 'function'
    ? target.getBoundingClientRect()
    : null;
  if (rect && (rect.width > 0 || rect.height > 0)) {
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  }
  return { x: event.clientX, y: event.clientY };
}

/**
 * Vben-style theme switch: switching to light expands the new snapshot outward from the click;
 * switching to dark shrinks the old snapshot into the click point. Skips on completion to avoid flicker.
 */
export function toggleThemeWithTransition(
  event: MouseEventLike | null,
  nextDark: boolean,
  commitState: (dark: boolean) => void,
): void {
  const update = () => {
    applyThemeToDom(nextDark);
    commitState(nextDark);
  };
  const doc = document as DocumentWithViewTransition;

  if (!event || typeof doc.startViewTransition !== 'function' || prefersReducedMotion()) {
    update();
    return;
  }

  const { x, y } = resolveOrigin(event);
  const endRadius = Math.hypot(
    Math.max(x, window.innerWidth - x),
    Math.max(y, window.innerHeight - y),
  );
  const transition = doc.startViewTransition(update);

  void transition.ready.then(() => {
    if (typeof document.documentElement.animate !== 'function') {
      transition.skipTransition();
      return;
    }
    // Light: new snapshot expands outward from click. Dark: old light snapshot on top shrinks into click.
    const clipPath = [
      `circle(0px at ${x}px ${y}px)`,
      `circle(${endRadius}px at ${x}px ${y}px)`,
    ];
    const animation = document.documentElement.animate(
      {
        clipPath: nextDark ? [...clipPath].reverse() : clipPath,
      },
      {
        duration: THEME_TRANSITION_DURATION,
        easing: 'ease-in',
        pseudoElement: nextDark ? '::view-transition-old(root)' : '::view-transition-new(root)',
      },
    );
    animation.onfinish = () => {
      transition.skipTransition();
    };
  }).catch(() => undefined);
}
