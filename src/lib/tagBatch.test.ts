import { describe, expect, it } from 'vitest';
import { addTagToList, mapWithConcurrency, removeTagFromList, renameInPinnedList, renameTagInList, validateSingleTag } from './tagBatch';

describe('tagBatch helpers', () => {
  it('validates single tag names', () => {
    expect(validateSingleTag('生产')).toBeNull();
    expect(validateSingleTag('   ')).toContain('请输入');
    expect(validateSingleTag('a,b')).toContain('逗号');
    expect(validateSingleTag('中，文')).toContain('逗号');
    expect(validateSingleTag('x'.repeat(33))).toContain('32');
  });

  it('renames/removes/adds tags without duplicates', () => {
    expect(renameTagInList(['生产', '财务'], '生产', '核心生产')).toEqual(['核心生产', '财务']);
    expect(renameTagInList(['生产', '财务'], '生产', '财务')).toEqual(['财务']);
    expect(removeTagFromList(['生产', '财务'], '生产')).toEqual(['财务']);
    expect(addTagToList(['财务'], '生产')).toEqual(['财务', '生产']);
    expect(addTagToList(['财务'], '财务')).toEqual(['财务']);
  });

  it('renames pinned tags in place preserving order and deduping', () => {
    expect(renameInPinnedList(['办公', '生产', '财务'], '生产', '核心')).toEqual(['办公', '核心', '财务']);
    expect(renameInPinnedList(['办公', '核心', '财务'], '办公', '核心')).toEqual(['核心', '财务']);
  });

  it('bounds concurrency and counts partial failures', async () => {
    let active = 0;
    let peak = 0;
    const items = Array.from({ length: 10 }, (_, index) => index);
    const result = await mapWithConcurrency(items, 3, async (item) => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
      if (item % 3 === 0) throw new Error('mock failure');
    });
    expect(peak).toBeLessThanOrEqual(3);
    expect(result.total).toBe(10);
    expect(result.succeeded).toBe(6);
    expect(result.failed).toBe(4);
  });

  it('handles empty input list', async () => {
    expect(await mapWithConcurrency([], 4, async () => undefined)).toEqual({ total: 0, succeeded: 0, failed: 0 });
  });
});
