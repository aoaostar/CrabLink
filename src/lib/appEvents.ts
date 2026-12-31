import { listen } from '@tauri-apps/api/event';

/** 在 jsdom / 非 Tauri 预览环境下安全订阅事件，统一吞掉后端不可用导致的 Promise 拒绝。 */
export function listenSafe<T>(event: string, handler: (payload: T) => void): Promise<() => void> {
  try {
    return Promise.resolve(listen<T>(event, (e) => handler(e.payload))).catch(() => () => {});
  } catch {
    return Promise.resolve(() => {});
  }
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
