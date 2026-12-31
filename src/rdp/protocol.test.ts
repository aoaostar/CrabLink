import { describe, expect, it } from 'vitest';
import { decodeFrame, encodeInput, FRAME_HEADER_BYTES } from './protocol';
import { scancodeFor } from './keys';

describe('desktop RDP binary protocol', () => {
  it('decodes a little-endian dirty rectangle', () => {
    const data = new ArrayBuffer(FRAME_HEADER_BYTES + 4);
    const view = new DataView(data);
    [67, 82, 68, 80].forEach((byte, index) => view.setUint8(index, byte));
    view.setUint8(4, 1);
    view.setUint8(5, 1);
    view.setUint16(8, 1, true);
    view.setUint16(10, 1, true);
    view.setUint16(16, 1, true);
    view.setUint16(18, 1, true);
    view.setUint32(20, 12, true);
    view.setUint32(24, 4, true);
    new Uint8Array(data, FRAME_HEADER_BYTES).set([8, 16, 32, 255]);
    const frame = decodeFrame(data);
    expect(frame.sequence).toBe(12);
    expect(Array.from(frame.pixels)).toEqual([8, 16, 32, 255]);
    expect(() => decodeFrame(data.slice(0, data.byteLength - 1))).toThrow();
  });

  it('maps desktop keys and emits fixed-size input packets', () => {
    const key = scancodeFor('MetaLeft');
    expect(key).toEqual({ code: 0x5b, extended: true });
    const data = encodeInput('keydown', key);
    const view = new DataView(data);
    expect(view.getUint8(5)).toBe(1);
    expect(view.getUint8(6)).toBe(1);
    expect(view.getUint32(12, true)).toBe(0x5b);
  });
});
