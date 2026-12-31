const MODIFIER_KEYS = new Set(['Control', 'Alt', 'Shift', 'Meta']);

const SYMBOL_CODES: Record<string, string> = {
  Backquote: '`',
  Minus: '-',
  Equal: '=',
  BracketLeft: '[',
  BracketRight: ']',
  Backslash: '\\',
  Semicolon: ';',
  Quote: "'",
  Comma: ',',
  Period: '.',
  Slash: '/',
};

function keyPartFromCode(code: string): string | null {
  if (!code || MODIFIER_KEYS.has(code)) return null;
  if (/^Key[A-Z]$/.test(code)) return code.slice(3); // 例：KeyK -> K
  if (/^Digit[0-9]$/.test(code)) return code.slice(5);
  if (/^F([1-9]|1[0-9]|2[0-4])$/.test(code)) return code;
  if (code === 'Space') return 'Space';
  if (code === 'Escape') return null; // Esc 保留给窗口/弹窗关闭语义，且 Ctrl+Esc 会打开开始菜单
  if (SYMBOL_CODES[code]) return SYMBOL_CODES[code];
  // 其余如 ArrowUp / Home / End / PageUp / Delete / Insert / Backspace / Enter / Tab / Numpad1 均能被后端解析
  return code;
}

/**
 * 把键盘按下事件转换为后端 global-shortcut 可解析的字符串（如 "Ctrl+Alt+K"、"Alt+Space"）。
 * 纯修饰键按下返回空对象表示继续等待；非法组合返回 error。
 */
export function shortcutFromKeyboardEvent(event: KeyboardEvent): { shortcut?: string; error?: string } {
  if (MODIFIER_KEYS.has(event.key)) return {};
  const keyPart = keyPartFromCode(event.code);
  if (!keyPart) return { error: '该按键不支持设为全局快捷键，请使用字母、数字、空格或功能键组合' };
  if (!event.ctrlKey && !event.altKey && !event.metaKey) {
    return { error: '请同时按住 Ctrl、Alt 或 Win 修饰键（仅 Shift 容易在输入时误触发）' };
  }
  const parts: string[] = [];
  if (event.ctrlKey) parts.push('Ctrl');
  if (event.altKey) parts.push('Alt');
  if (event.shiftKey) parts.push('Shift');
  if (event.metaKey) parts.push('Super');
  parts.push(keyPart);
  return { shortcut: parts.join('+') };
}

/** 把后端保存的快捷键字符串格式化为易读形式，如 "Alt+Space" -> "Alt + Space"。 */
export function formatShortcutLabel(raw: string | null | undefined): string {
  if (!raw?.trim()) return '未启用';
  return raw
    .trim()
    .split('+')
    .map((part) => {
      const trimmed = part.trim();
      const lower = trimmed.toLowerCase();
      if (lower === 'control' || lower === 'ctrl') return 'Ctrl';
      if (lower === 'alt' || lower === 'option') return 'Alt';
      if (lower === 'shift') return 'Shift';
      if (lower === 'super' || lower === 'win' || lower === 'meta') return 'Win';
      if (lower.startsWith('key') && lower.length === 4) return lower.slice(3).toUpperCase();
      if (lower.startsWith('digit') && lower.length === 6) return lower.slice(5);
      if (lower === 'space') return 'Space';
      if (trimmed.length === 1) return trimmed.toUpperCase();
      return trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
    })
    .join(' + ');
}
