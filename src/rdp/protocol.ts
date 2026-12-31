export const RDP_VERSION = 1;
export const FRAME_HEADER_BYTES = 32;
export const INPUT_BYTES = 20;
export const MAX_FRAME_BYTES = 64 * 1024 * 1024;

export interface Frame {
  desktopWidth: number;
  desktopHeight: number;
  x: number;
  y: number;
  width: number;
  height: number;
  sequence: number;
  pixels: Uint8ClampedArray<ArrayBuffer>;
}

export type InputKind = 'keydown' | 'keyup' | 'mousemove' | 'mousedown' | 'mouseup' | 'wheel' | 'release' | 'unicode-down' | 'unicode-up';
const kinds: Record<InputKind, number> = { keydown: 1, keyup: 2, mousemove: 3, mousedown: 4, mouseup: 5, wheel: 6, release: 7, 'unicode-down': 8, 'unicode-up': 9 };

export function decodeFrame(buffer: ArrayBuffer): Frame {
  if (buffer.byteLength < FRAME_HEADER_BYTES) throw new Error('画面帧长度不足');
  const view = new DataView(buffer);
  if (String.fromCharCode(view.getUint8(0), view.getUint8(1), view.getUint8(2), view.getUint8(3)) !== 'CRDP') throw new Error('画面帧标识无效');
  if (view.getUint8(4) !== RDP_VERSION || view.getUint8(5) !== 1) throw new Error('画面帧版本不受支持');
  const frame = {
    desktopWidth: view.getUint16(8, true), desktopHeight: view.getUint16(10, true),
    x: view.getUint16(12, true), y: view.getUint16(14, true),
    width: view.getUint16(16, true), height: view.getUint16(18, true), sequence: view.getUint32(20, true),
  };
  const payloadLength = view.getUint32(24, true);
  const expected = frame.width * frame.height * 4;
  if (!frame.desktopWidth || !frame.desktopHeight || !frame.width || !frame.height
    || frame.x + frame.width > frame.desktopWidth || frame.y + frame.height > frame.desktopHeight
    || expected > MAX_FRAME_BYTES || payloadLength !== expected || buffer.byteLength !== FRAME_HEADER_BYTES + payloadLength) {
    throw new Error('画面帧几何或负载无效');
  }
  const pixels = new Uint8ClampedArray(payloadLength);
  pixels.set(new Uint8Array(buffer, FRAME_HEADER_BYTES, payloadLength));
  return { ...frame, pixels };
}

export function paintFrame(canvas: HTMLCanvasElement, frame: Frame): boolean {
  const resized = canvas.width !== frame.desktopWidth || canvas.height !== frame.desktopHeight;
  if (resized) { canvas.width = frame.desktopWidth; canvas.height = frame.desktopHeight; }
  const context = canvas.getContext('2d', { alpha: false });
  if (!context) throw new Error('当前 WebView 无法创建 Canvas 2D 上下文');
  context.putImageData(new ImageData(frame.pixels, frame.width, frame.height), frame.x, frame.y);
  return resized;
}

export function encodeInput(kind: InputKind, options: { x?: number; y?: number; code?: number; extended?: boolean; button?: number; vertical?: boolean; amount?: number } = {}): ArrayBuffer {
  const buffer = new ArrayBuffer(INPUT_BYTES);
  const view = new DataView(buffer);
  [67, 82, 68, 80].forEach((byte, index) => view.setUint8(index, byte));
  view.setUint8(4, RDP_VERSION);
  view.setUint8(5, kinds[kind]);
  view.setUint8(6, (options.extended ? 1 : 0) | (options.vertical ? 2 : 0));
  view.setUint8(7, options.button ?? 0);
  view.setUint16(8, clamp(options.x ?? 0, 0, 65535), true);
  view.setUint16(10, clamp(options.y ?? 0, 0, 65535), true);
  view.setUint32(12, (options.code ?? options.amount ?? 0) >>> 0, true);
  return buffer;
}

export function clamp(value: number, minimum: number, maximum: number): number {
  return Math.min(maximum, Math.max(minimum, Math.round(value)));
}
