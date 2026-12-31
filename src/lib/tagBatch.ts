export interface BatchSummary {
  total: number;
  succeeded: number;
  failed: number;
}

/** 校验单个标签名称（不允许逗号分隔多个标签）。 */
export function validateSingleTag(tag: string): string | null {
  const trimmed = tag.trim();
  if (!trimmed) return '请输入标签名称';
  if (Array.from(trimmed).length > 32) return '标签不能超过 32 个字符';
  if (/[,，]/.test(trimmed)) return '单个标签名称不能包含逗号';
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return '标签不能包含控制字符';
  return null;
}

export function renameTagInList(tags: string[], oldTag: string, newTag: string): string[] {
  const target = newTag.trim();
  const next: string[] = [];
  for (const tag of tags) {
    const mapped = tag === oldTag ? target : tag;
    if (mapped && !next.includes(mapped)) next.push(mapped);
  }
  return next;
}

export function removeTagFromList(tags: string[], target: string): string[] {
  return tags.filter((tag) => tag !== target);
}

export function addTagToList(tags: string[], target: string): string[] {
  const trimmed = target.trim();
  if (!trimmed || tags.includes(trimmed)) return [...tags];
  return [...tags, trimmed];
}

/** 固定标签数组中原地重命名：保留原有顺序，若新名称已存在则去重。 */
export function renameInPinnedList(pinnedTags: string[], oldTag: string, newTag: string): string[] {
  const target = newTag.trim();
  if (!target) return [...pinnedTags];
  const next: string[] = [];
  for (const item of pinnedTags) {
    const mapped = item === oldTag ? target : item;
    if (!next.includes(mapped)) next.push(mapped);
  }
  return next;
}

/** 有界并发执行任务，单条失败不影响其余任务，返回汇总统计。 */
export async function mapWithConcurrency<T>(
  items: readonly T[],
  concurrency: number,
  task: (item: T) => Promise<unknown>,
): Promise<BatchSummary> {
  let succeeded = 0;
  let failed = 0;
  let cursor = 0;
  const workerCount = Math.max(1, Math.min(concurrency, items.length));
  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (cursor < items.length) {
      const item = items[cursor++];
      try {
        await task(item);
        succeeded += 1;
      } catch {
        failed += 1;
      }
    }
  }));
  return { total: items.length, succeeded, failed };
}
