import { useSyncExternalStore } from 'react';

/** 会话标签缩略图：以标签 key 为索引保存最新帧的 dataURL，窗口内共享。 */
const thumbnails = new Map<string, string>();
let version = 0;
const listeners = new Set<() => void>();

function emit(): void {
  version += 1;
  for (const listener of listeners) listener();
}

export function setThumbnail(key: string, dataUrl: string): void {
  if (thumbnails.get(key) === dataUrl) return;
  thumbnails.set(key, dataUrl);
  emit();
}

export function removeThumbnail(key: string): void {
  if (thumbnails.delete(key)) emit();
}

export function getThumbnail(key: string): string | undefined {
  return thumbnails.get(key);
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useThumbnailVersion(): number {
  return useSyncExternalStore(subscribe, () => version, () => version);
}

/** 把当前桌面帧压缩成约 320px 宽的 JPEG 预览；任何失败都静默降级为无预览。 */
export async function captureThumbnail(snapshot: () => Promise<Blob | null>): Promise<string | null> {
  if (typeof createImageBitmap !== 'function' || typeof document === 'undefined') return null;
  try {
    const blob = await snapshot();
    if (!blob) return null;
    const bitmap = await createImageBitmap(blob);
    const width = 320;
    const height = Math.max(1, Math.round(bitmap.height * width / Math.max(1, bitmap.width)));
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d');
    if (!context) { bitmap.close(); return null; }
    context.drawImage(bitmap, 0, 0, width, height);
    bitmap.close();
    return canvas.toDataURL('image/jpeg', 0.6);
  } catch {
    return null;
  }
}
