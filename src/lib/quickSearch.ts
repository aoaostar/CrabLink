import type { Connection } from '@/api';

export interface QuickSearchResult {
  items: Connection[];
  /** 当前正在输入的标签前缀（不含 #）；不在标签输入状态时返回 null。 */
  activeTagPrefix: string | null;
  /** 与当前标签前缀匹配的可补全标签候选。 */
  tagSuggestions: string[];
}

/**
 * 快速连接小窗过滤：
 * - `#标签` 按标签前缀过滤（可与其他关键词空格组合，如 "#生产 财务"）；
 * - 普通关键词按空格分词，匹配名称、主机、host:port、端口、账号、备注（全部命中）；
 * - 默认列表按最近使用时间倒序排列，方便呼出后直接回车连接最近使用的机器。
 */
export function filterQuickSearchConnections(connections: Connection[], rawQuery: string): QuickSearchResult {
  const query = rawQuery.trim();
  const tokens = query ? query.split(/\s+/) : [];

  let activeTagPrefix: string | null = null;
  const tagFilters: string[] = [];
  const keywords: string[] = [];

  tokens.forEach((token, index) => {
    if (token.startsWith('#')) {
      const tagText = token.slice(1);
      tagFilters.push(tagText);
      // 最后一个 token 是 #xxx（或仅输入 #）时视为仍在输入该标签，可用 Tab 补全
      if (index === tokens.length - 1 && !rawQuery.endsWith(' ')) {
        activeTagPrefix = tagText.toLowerCase();
      }
    } else if (token) {
      keywords.push(token.toLowerCase());
    }
  });

  const allTags = new Set<string>();
  for (const item of connections) {
    for (const tag of item.tags) allTags.add(tag);
  }
  const tagSuggestions = activeTagPrefix === null
    ? []
    : Array.from(allTags)
        .filter((tag) => tag.toLowerCase().startsWith(activeTagPrefix!))
        .sort((a, b) => a.localeCompare(b, 'zh-CN'));

  const filtered = connections.filter((item) => {
    for (const tagFilter of tagFilters) {
      const needle = tagFilter.toLowerCase();
      // 纯 "#" 要求连接至少有一个标签；完整 "#tag" 允许前缀匹配该标签
      const hit = needle
        ? item.tags.some((tag) => tag.toLowerCase().startsWith(needle))
        : item.tags.length > 0;
      if (!hit) return false;
    }
    if (keywords.length === 0) return true;
    const fields = [
      item.name.toLowerCase(),
      item.host.toLowerCase(),
      `${item.host}:${item.port}`.toLowerCase(),
      String(item.port),
      item.username.toLowerCase(),
      item.description.toLowerCase(),
      item.tags.join(' ').toLowerCase(),
    ];
    return keywords.every((keyword) => fields.some((field) => field.includes(keyword)));
  });

  const sorted = [...filtered];
  if (tokens.length === 0) {
    sorted.sort((a, b) => {
      if (a.last_used_at && b.last_used_at) return b.last_used_at.localeCompare(a.last_used_at);
      if (a.last_used_at) return -1;
      if (b.last_used_at) return 1;
      return 0;
    });
  } else {
    const firstKeyword = keywords[0] ?? '';
    if (firstKeyword) {
      sorted.sort((a, b) => {
        const score = (item: Connection) => {
          const name = item.name.toLowerCase();
          if (name === firstKeyword) return 0;
          if (name.startsWith(firstKeyword)) return 1;
          if (item.host.toLowerCase().startsWith(firstKeyword)) return 2;
          if (name.includes(firstKeyword)) return 3;
          return 4;
        };
        return score(a) - score(b);
      });
    }
  }

  return { items: sorted, activeTagPrefix, tagSuggestions };
}

/** Tab 补全：把末尾的 #前缀 替换为选中的完整标签并补一个空格。 */
export function completeTagQuery(rawQuery: string, tag: string): string {
  if (!rawQuery.endsWith('#') && !/#([^#\s]*)$/.test(rawQuery)) return rawQuery;
  return rawQuery.replace(/#([^#\s]*)$/, `#${tag} `);
}
