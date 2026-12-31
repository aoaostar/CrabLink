import '@testing-library/jest-dom/vitest';
import { cleanup } from '@testing-library/react';
import { afterEach, vi } from 'vitest';

afterEach(cleanup);

vi.mock('lottie-web', () => ({ default: { loadAnimation: vi.fn(() => ({ play: vi.fn(), stop: vi.fn(), destroy: vi.fn(), addEventListener: vi.fn(), removeEventListener: vi.fn() })) } }));
Object.defineProperty(window, 'matchMedia', { writable: true, value: (query: string) => ({ matches: false, media: query, onchange: null, addListener: () => undefined, removeListener: () => undefined, addEventListener: () => undefined, removeEventListener: () => undefined, dispatchEvent: () => false }) });
class ResizeObserverMock { observe() {} unobserve() {} disconnect() {} }
Object.defineProperty(globalThis, 'ResizeObserver', { writable: true, value: ResizeObserverMock });
const canvasContext = new Proxy<Record<PropertyKey, unknown>>({ measureText: () => ({ width: 0 }), getImageData: () => ({ data: new Uint8ClampedArray(4) }), createLinearGradient: () => ({ addColorStop: () => undefined }), createRadialGradient: () => ({ addColorStop: () => undefined }) }, { get(target, property) { return property in target ? target[property] : () => undefined; } });
Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', { writable: true, value: () => canvasContext });
const emptyRect = { x: 0, y: 0, top: 0, right: 0, bottom: 0, left: 0, width: 0, height: 0, toJSON: () => ({}) };
Object.defineProperty(Range.prototype, 'getBoundingClientRect', { writable: true, value: () => emptyRect });
Object.defineProperty(Range.prototype, 'getClientRects', { writable: true, value: () => ({ length: 0, item: () => null, [Symbol.iterator]: [][Symbol.iterator] }) });

if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = () => undefined;
Element.prototype.hasPointerCapture = () => false;
Element.prototype.setPointerCapture = () => undefined;
Element.prototype.releasePointerCapture = () => undefined;
