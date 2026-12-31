import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyThemeToDom, THEME_STORAGE_KEY, toggleThemeWithTransition } from './themeTransition';

type AnimateOptions = KeyframeAnimationOptions & { pseudoElement?: string };

function setStartViewTransition(fn: unknown) {
  Object.defineProperty(document, 'startViewTransition', { configurable: true, writable: true, value: fn });
}

function setReducedMotion(matches: boolean) {
  window.matchMedia = vi.fn().mockReturnValue({ matches }) as unknown as typeof window.matchMedia;
}

describe('themeTransition', () => {
  let animateMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    localStorage.clear();
    document.documentElement.classList.remove('dark');
    document.body.removeAttribute('theme-mode');
    setStartViewTransition(undefined);
    setReducedMotion(false);
    animateMock = vi.fn().mockReturnValue({ onfinish: null });
    document.documentElement.animate = animateMock as unknown as typeof document.documentElement.animate;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('applyThemeToDom updates both dark selectors and localStorage', () => {
    applyThemeToDom(true);
    expect(document.documentElement.classList.contains('dark')).toBe(true);
    expect(document.body.getAttribute('theme-mode')).toBe('dark');
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe('dark');

    applyThemeToDom(false);
    expect(document.documentElement.classList.contains('dark')).toBe(false);
    expect(document.body.getAttribute('theme-mode')).toBe('light');
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe('light');
  });

  it('switches immediately when View Transitions API is unavailable', () => {
    const commit = vi.fn();
    toggleThemeWithTransition({ clientX: 100, clientY: 100 } as MouseEvent, true, commit);
    expect(commit).toHaveBeenCalledWith(true);
    expect(document.documentElement.classList.contains('dark')).toBe(true);
    expect(animateMock).not.toHaveBeenCalled();
  });

  it('switches immediately when prefers-reduced-motion is enabled', () => {
    setReducedMotion(true);
    const startViewTransition = vi.fn();
    setStartViewTransition(startViewTransition);
    const commit = vi.fn();

    toggleThemeWithTransition({ clientX: 100, clientY: 100 } as MouseEvent, false, commit);
    expect(startViewTransition).not.toHaveBeenCalled();
    expect(commit).toHaveBeenCalledWith(false);
    expect(document.body.getAttribute('theme-mode')).toBe('light');
  });

  it.each([
    { nextDark: false, pseudo: '::view-transition-new(root)', reversed: false },
    { nextDark: true, pseudo: '::view-transition-old(root)', reversed: true },
  ])('animates 450ms transition for nextDark=$nextDark and skips on finish', async ({ nextDark, pseudo, reversed }) => {
    const skipTransition = vi.fn();
    const startViewTransition = vi.fn((update: () => void) => {
      update();
      return { ready: Promise.resolve(), skipTransition };
    });
    setStartViewTransition(startViewTransition);
    const commit = vi.fn();

    const width = window.innerWidth;
    const height = window.innerHeight;
    const x = 120;
    const y = 80;
    const expectedRadius = Math.hypot(Math.max(x, width - x), Math.max(y, height - y));
    const clip = [`circle(0px at ${x}px ${y}px)`, `circle(${expectedRadius}px at ${x}px ${y}px)`];

    toggleThemeWithTransition({ clientX: x, clientY: y } as MouseEvent, nextDark, commit);

    expect(startViewTransition).toHaveBeenCalledTimes(1);
    expect(commit).toHaveBeenCalledWith(nextDark);
    expect(document.documentElement.classList.contains('dark')).toBe(nextDark);

    await vi.waitFor(() => expect(animateMock).toHaveBeenCalledTimes(1));
    const [keyframes, options] = animateMock.mock.calls[0] as [Keyframe[] | PropertyIndexedKeyframes, AnimateOptions];
    expect(keyframes).toEqual({
      clipPath: reversed ? [...clip].reverse() : clip,
    });
    expect(options.duration).toBe(450);
    expect(options.easing).toBe('ease-in');
    expect(options.pseudoElement).toBe(pseudo);

    const animation = animateMock.mock.results[0].value as { onfinish: (() => void) | null };
    expect(animation.onfinish).toBeTypeOf('function');
    animation.onfinish?.();
    expect(skipTransition).toHaveBeenCalledTimes(1);
  });

  it('uses the button center for keyboard-triggered clicks at (0, 0)', async () => {
    setStartViewTransition((update: () => void) => {
      update();
      return { ready: Promise.resolve(), skipTransition: vi.fn() };
    });
    const target = document.createElement('button');
    target.getBoundingClientRect = () => ({ left: 200, top: 40, width: 40, height: 32, right: 240, bottom: 72, x: 200, y: 40, toJSON() {} });

    toggleThemeWithTransition(
      { clientX: 0, clientY: 0, currentTarget: target } as unknown as MouseEvent,
      false,
      vi.fn(),
    );

    await vi.waitFor(() => expect(animateMock).toHaveBeenCalledTimes(1));
    const [keyframes] = animateMock.mock.calls[0] as [{ clipPath: string[] }];
    expect(keyframes.clipPath[0]).toBe('circle(0px at 220px 56px)');
  });
});
