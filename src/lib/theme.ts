import { useEffect, useState } from 'react';

export type ThemeMode = 'light' | 'dark' | 'system';
export const THEME_STORAGE_KEY = 'crablink-desktop-theme';

export function loadThemeMode(): ThemeMode {
  try {
    const value = localStorage.getItem(THEME_STORAGE_KEY);
    return value === 'light' || value === 'system' ? value : 'dark';
  } catch {
    return 'dark';
  }
}

export function persistThemeMode(mode: ThemeMode): void {
  try {
    localStorage.setItem(THEME_STORAGE_KEY, mode);
  } catch {
    // 存储不可用时仅保留内存态。
  }
}

export function systemPrefersDark(): boolean {
  return typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-color-scheme: dark)').matches
    : true;
}

export function resolveDark(mode: ThemeMode, systemDark: boolean): boolean {
  return mode === 'system' ? systemDark : mode === 'dark';
}

/** 把主题应用到 Tailwind 与 WebView 共用的两个选择器（不写存储，由调用方负责持久化）。 */
export function applyThemeClass(dark: boolean): void {
  document.body.setAttribute('theme-mode', dark ? 'dark' : 'light');
  document.documentElement.classList.toggle('dark', dark);
}

/** 跟随系统主题变化；非 system 模式下返回值不影响 resolveDark 结果。 */
export function useSystemDark(): boolean {
  const [systemDark, setSystemDark] = useState(systemPrefersDark);
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return;
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    const listener = (event: MediaQueryListEvent) => setSystemDark(event.matches);
    setSystemDark(media.matches);
    media.addEventListener('change', listener);
    return () => media.removeEventListener('change', listener);
  }, []);
  return systemDark;
}
