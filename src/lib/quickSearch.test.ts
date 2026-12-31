import { describe, expect, it } from 'vitest';
import type { Connection } from '@/api';
import { completeTagQuery, filterQuickSearchConnections } from './quickSearch';

function conn(partial: Partial<Connection> & { id: string; name: string }): Connection {
  return {
    protocol: 'rdp', host: '192.168.60.1', port: 3389, username: 'admin', tags: [],
    description: '', has_password: true, server_key_fingerprint: null,
    width: 1920, height: 1080, scale_factor: 100, dynamic_resolution: true, clipboard: true,
    last_used_at: null, created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z',
    ...partial,
  };
}

const fixture: Connection[] = [
  conn({ id: '1', name: '长沙 - 测试环境', host: '192.168.60.228', username: 'administrator', tags: ['测试环境', 'farm'], last_used_at: '2026-12-31T01:00:00Z' }),
  conn({ id: '2', name: 'Hub - 云班级', host: '192.168.60.233', username: 'admin', tags: ['云班级', 'farm'], last_used_at: '2026-12-30T01:00:00Z' }),
  conn({ id: '3', name: 'Hub - 安教Farm', host: '192.168.50.141', username: 'sqakhangz', tags: ['farm'] }),
];

describe('filterQuickSearchConnections', () => {
  it('lists most recently used connections first on empty query', () => {
    const result = filterQuickSearchConnections(fixture, '');
    expect(result.items.map((item) => item.id)).toEqual(['1', '2', '3']);
    expect(result.activeTagPrefix).toBeNull();
  });

  it('matches keywords against name, ip, port and username', () => {
    expect(filterQuickSearchConnections(fixture, '长沙').items.map((i) => i.id)).toEqual(['1']);
    expect(filterQuickSearchConnections(fixture, '60.233').items.map((i) => i.id)).toEqual(['2']);
    expect(filterQuickSearchConnections(fixture, 'sqakhangz').items.map((i) => i.id)).toEqual(['3']);
  });

  it('filters by #tag and supports combining with keywords plus Tab completion', () => {
    const tagOnly = filterQuickSearchConnections(fixture, '#云班级');
    expect(tagOnly.items.map((i) => i.id)).toEqual(['2']);
    expect(tagOnly.activeTagPrefix).toBe('云班级');

    const combined = filterQuickSearchConnections(fixture, '#farm Hub');
    expect(combined.items.map((i) => i.id)).toEqual(['2', '3']);

    const partial = filterQuickSearchConnections(fixture, '#测');
    expect(partial.tagSuggestions).toContain('测试环境');
    expect(completeTagQuery('#测', '测试环境')).toBe('#测试环境 ');
    expect(completeTagQuery('#', 'farm')).toBe('#farm ');
  });
});
