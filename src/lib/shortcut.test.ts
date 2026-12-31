import { describe, expect, it } from 'vitest';
import { formatShortcutLabel, shortcutFromKeyboardEvent } from './shortcut';

function makeEvent(init: Partial<KeyboardEvent> & { code: string; key: string }): KeyboardEvent {
  return new KeyboardEvent('keydown', { bubbles: true, ...init });
}

describe('shortcutFromKeyboardEvent', () => {
  it('formats Ctrl / Alt / Shift / Super combos for backend parser', () => {
    expect(shortcutFromKeyboardEvent(makeEvent({ code: 'Space', key: ' ', altKey: true }))).toEqual({ shortcut: 'Alt+Space' });
    expect(shortcutFromKeyboardEvent(makeEvent({ code: 'KeyK', key: 'k', ctrlKey: true, altKey: true }))).toEqual({ shortcut: 'Ctrl+Alt+K' });
    expect(shortcutFromKeyboardEvent(makeEvent({ code: 'Space', key: ' ', metaKey: true }))).toEqual({ shortcut: 'Super+Space' });
  });

  it('waits on bare modifier press and rejects Shift-only or bare letters', () => {
    expect(shortcutFromKeyboardEvent(makeEvent({ code: 'ControlLeft', key: 'Control', ctrlKey: true }))).toEqual({});
    expect(shortcutFromKeyboardEvent(makeEvent({ code: 'KeyK', key: 'k' })).error).toBeTruthy();
    expect(shortcutFromKeyboardEvent(makeEvent({ code: 'KeyK', key: 'K', shiftKey: true })).error).toBeTruthy();
  });

  it('formats labels for display and default unset state', () => {
    expect(formatShortcutLabel(null)).toBe('未启用');
    expect(formatShortcutLabel('')).toBe('未启用');
    expect(formatShortcutLabel('Ctrl+Alt+K')).toBe('Ctrl + Alt + K');
    expect(formatShortcutLabel('control+alt+KeyK')).toBe('Ctrl + Alt + K');
    expect(formatShortcutLabel('Alt+Space')).toBe('Alt + Space');
  });
});
