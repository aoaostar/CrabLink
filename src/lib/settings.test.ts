import { beforeEach, describe, expect, it } from 'vitest';
import { toConnectionInput, type Connection } from '../api';
import {
  DESKTOP_SETTINGS_KEY,
  DEFAULT_DESKTOP_SETTINGS,
  loadDesktopSettings,
  matchesSelectedTags,
  mergeTagDraft,
  sanitizeTagList,
  saveDesktopSettings,
  validateConnectionName,
} from './settings';

describe('desktop settings and tag helpers', () => {
  beforeEach(() => { localStorage.clear(); });

  it('persists settings and falls back safely on corrupt storage', () => {
    expect(loadDesktopSettings()).toEqual(DEFAULT_DESKTOP_SETTINGS);
    saveDesktopSettings({ defaultOpenDetached: true, rememberTagFilter: false, selectedTags: ['生产'], pinnedTags: ['生产', '办公'], closeAction: 'tray' });
    expect(loadDesktopSettings()).toEqual({ defaultOpenDetached: true, rememberTagFilter: false, selectedTags: ['生产'], pinnedTags: ['生产', '办公'], closeAction: 'tray' });

    // 固定标签单选：旧存储多选自动截断为 1 项，非法 closeAction 回退为 ask。
    localStorage.setItem(DESKTOP_SETTINGS_KEY, JSON.stringify({ selectedTags: ['生产', '办公'], closeAction: 'invalid' }));
    expect(loadDesktopSettings()).toEqual({ ...DEFAULT_DESKTOP_SETTINGS, selectedTags: ['生产'] });

    localStorage.setItem(DESKTOP_SETTINGS_KEY, '{broken-json');
    expect(loadDesktopSettings()).toEqual(DEFAULT_DESKTOP_SETTINGS);

    // 默认在独立窗口打开连接；显式关闭才返回 false，旧数据缺字段时按默认开启处理。
    localStorage.setItem(DESKTOP_SETTINGS_KEY, JSON.stringify({ rememberTagFilter: true }));
    expect(loadDesktopSettings().defaultOpenDetached).toBe(true);
    localStorage.setItem(DESKTOP_SETTINGS_KEY, JSON.stringify({ defaultOpenDetached: false }));
    expect(loadDesktopSettings().defaultOpenDetached).toBe(false);
  });

  it('sanitizes tag lists, validates names and merges comma-separated tag drafts', () => {
    expect(sanitizeTagList([' 生产 ', '生产', '', 'x'.repeat(33), 42])).toEqual(['生产']);
    expect(validateConnectionName('  ')).toBeTruthy();
    expect(validateConnectionName('a'.repeat(129))).toBeTruthy();
    expect(validateConnectionName('正常名称')).toBeNull();

    expect(mergeTagDraft(['生产'], '财务， 测试,生产')).toEqual({ tags: ['生产', '财务', '测试'] });
    expect(mergeTagDraft(['生产'], 'x'.repeat(33)).error).toBeTruthy();
    expect(mergeTagDraft(Array.from({ length: 20 }, (_, i) => `t${i}`), 'extra').error).toBeTruthy();
  });

  it('matches selected tags (single-select safe)', () => {
    expect(matchesSelectedTags(['生产', '财务'], [])).toBe(true);
    expect(matchesSelectedTags(['生产', '财务'], ['生产', '财务'])).toBe(true);
    expect(matchesSelectedTags(['生产'], ['生产', '财务'])).toBe(false);
  });

  it('builds update payloads that keep saved passwords untouched', () => {
    const connection: Connection = {
      id: 'c1', name: '旧名', protocol: 'rdp', host: '10.0.0.1', port: 3389, username: 'ops',
      tags: ['旧标签'], description: '备注', has_password: true, server_key_fingerprint: null,
      width: 1920, height: 1080, scale_factor: 125, dynamic_resolution: false, clipboard: false,
      last_used_at: null, created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z',
    };
    const input = toConnectionInput(connection, { name: '新名', tags: ['生产'] });
    expect(input).toMatchObject({ name: '新名', tags: ['生产'], host: '10.0.0.1', scaleFactor: 125, dynamicResolution: false, clipboard: false });
    expect('password' in input).toBe(false);
    expect('clearPassword' in input).toBe(false);
  });
});
