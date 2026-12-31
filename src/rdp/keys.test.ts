import { describe, expect, it } from 'vitest';
import { scancodeFor, shouldUseUnicode } from './keys';

describe('desktop RDP keyboard input policy', () => {
  it('preserves uppercase and international text as Unicode', () => {
    expect(shouldUseUnicode('C', false, false, false)).toBe(true);
    expect(shouldUseUnicode('中', false, false, false)).toBe(true);
    expect(shouldUseUnicode('😀', false, false, false)).toBe(true);
  });

  it('keeps command shortcuts and special keys on scancodes', () => {
    expect(shouldUseUnicode('c', true, false, false)).toBe(false);
    expect(shouldUseUnicode('Delete', false, false, false)).toBe(false);
    expect(scancodeFor('KeyC')).toEqual({ code: 0x2e, extended: false });
    expect(scancodeFor('Delete')).toEqual({ code: 0x53, extended: true });
  });
});
