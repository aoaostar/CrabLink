import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { useRef, type PointerEvent as ReactPointerEvent } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useTabPointerDrag, type PointerTabItem, type TabDropOutcome } from './tabDrag';

const mocks = vi.hoisted(() => ({
  cursor: { x: 0, y: 0 } as { x: number; y: number },
  tempLabel: 'rdp-preview-chip',
  createTearOff: vi.fn(async (_item: PointerTabItem, _grab: { x: number; y: number }) => mocks.tempLabel),
  onDrop: vi.fn((_outcome: TabDropOutcome) => undefined),
  onReorder: vi.fn((_active: string, _target: string) => undefined),
  findTarget: vi.fn(async (_x: number, _y: number, _exclude?: readonly string[]) => null as string | null),
  closeWindowByLabel: vi.fn(async (_label: string) => undefined),
  setExternalDropHover: vi.fn(async (_label: string | null, _active: boolean) => undefined),
  tempSetPosition: vi.fn(async (_pos: unknown) => undefined),
  tempSetSize: vi.fn(async (_size: unknown) => undefined),
  tempIgnoreCursor: vi.fn(async (_ignore: boolean) => undefined),
  selfSetPosition: vi.fn(async (_pos: unknown) => undefined),
}));

vi.mock('@tauri-apps/api/dpi', () => ({
  LogicalSize: class LogicalSize { constructor(public width: number, public height: number) {} },
}));
vi.mock('@tauri-apps/api/window', () => ({
  PhysicalPosition: class PhysicalPosition { constructor(public x: number, public y: number) {} },
  getAllWindows: vi.fn(async () => [{
    label: mocks.tempLabel,
    setPosition: mocks.tempSetPosition,
    setSize: mocks.tempSetSize,
    setIgnoreCursorEvents: mocks.tempIgnoreCursor,
  }]),
}));
vi.mock('./nativeDocking', () => ({
  closeWindowByLabel: (label: string) => mocks.closeWindowByLabel(label),
  releaseDragPreviewWindow: (label: string) => mocks.closeWindowByLabel(label),
  physicalCursorPoint: vi.fn(async () => ({ ...mocks.cursor })),
  findTabDropTarget: (x: number, y: number, exclude?: readonly string[]) => mocks.findTarget(x, y, exclude),
  setExternalDropHover: (label: string | null, active: boolean) => mocks.setExternalDropHover(label, active),
}));
vi.mock('./nativeWindow', () => ({
  currentNativeWindow: () => ({ label: 'source-window', setPosition: mocks.selfSetPosition }),
}));

const item: PointerTabItem = { key: 'tab-1', connectionId: 'conn-1', sessionId: 'sess-1', label: '服务器一', width: 1280, height: 720 };

function Harness({ moveWindowOnDrag = false }: { moveWindowOnDrag?: boolean }) {
  const stripRef = useRef<HTMLDivElement>(null);
  const { onTabPointerDown } = useTabPointerDrag({
    stripRef,
    moveWindowOnDrag,
    createTearOffWindow: mocks.createTearOff,
    onReorder: mocks.onReorder,
    onDrop: mocks.onDrop,
  });
  const stripRect = { x: 0, y: 0, left: 0, top: 0, right: 420, bottom: 32, width: 420, height: 32, toJSON: () => ({}) } as DOMRect;
  return (
    <div
      ref={(el) => {
        stripRef.current = el;
        if (el) el.getBoundingClientRect = () => stripRect;
      }}
    >
      <div
        data-tab-key={item.key}
        onPointerDown={(event: ReactPointerEvent<HTMLDivElement>) => onTabPointerDown(event, item)}
      >
        <button type="button" data-tab-drag-handle="true">服务器一</button>
      </div>
    </div>
  );
}

function rectMove(x: number, y: number, extra: Record<string, unknown> = {}) {
  mocks.cursor = { x, y };
  fireEvent.pointerMove(window, { pointerId: 1, clientX: x, clientY: y, buttons: 1, pointerType: 'mouse', ...extra });
}

function releaseAt(x: number, y: number, pointerId = 1) {
  mocks.cursor = { x, y };
  fireEvent.pointerUp(window, { pointerId, clientX: x, clientY: y, buttons: 0, pointerType: 'mouse' });
}

function startAt(x = 40, y = 16, pointerId = 1) {
  render(<Harness />);
  const tab = document.querySelector('[data-tab-key="tab-1"]') as HTMLElement;
  fireEvent.pointerDown(tab, { button: 0, pointerId, clientX: x, clientY: y });
}

describe('useTabPointerDrag tear-off UX', () => {
  beforeEach(() => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1400 });
    Element.prototype.setPointerCapture = () => undefined;
    mocks.cursor = { x: 40, y: 16 };
    mocks.createTearOff.mockClear();
    mocks.onDrop.mockClear();
    mocks.onReorder.mockClear();
    mocks.findTarget.mockReset().mockResolvedValue(null);
    mocks.closeWindowByLabel.mockClear();
    mocks.tempSetPosition.mockClear();
    mocks.tempSetSize.mockClear();
    mocks.tempIgnoreCursor.mockClear();
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });

  afterEach(() => {
    vi.useRealTimers();
    cleanup();
  });

  it('creates a compact preview chip when dragging upward out of the strip and expands it on desktop drop', async () => {
    startAt(40, 16);
    act(() => { rectMove(40, -24); });
    await waitFor(() => expect(mocks.createTearOff).toHaveBeenCalledTimes(1));
    expect(mocks.createTearOff.mock.calls[0][1]).toEqual({ x: expect.any(Number), y: expect.any(Number) });

    act(() => { rectMove(500, 400); });
    act(() => { releaseAt(500, 400); });
    await waitFor(() => expect(mocks.onDrop).toHaveBeenCalledTimes(1));
    const outcome = mocks.onDrop.mock.calls[0][0] as TabDropOutcome;
    expect(outcome.cancelled).toBe(false);
    expect(outcome.targetLabel).toBeNull();
    expect(outcome.tempLabel).toBe('rdp-preview-chip');
    expect(mocks.tempSetSize).toHaveBeenCalledWith(expect.objectContaining({ width: 1280 }));
    expect(mocks.tempIgnoreCursor).toHaveBeenCalledWith(false);
  });

  it('cancels and destroys the preview immediately when dragged back onto the source strip, and on self-strip release', async () => {
    startAt(40, 16);
    act(() => { rectMove(60, 220); });
    await waitFor(() => expect(mocks.createTearOff).toHaveBeenCalledTimes(1));

    // Return to the source strip: preview is torn down right away, before mouse release.
    act(() => { rectMove(60, 16); });
    await waitFor(() => expect(mocks.closeWindowByLabel).toHaveBeenCalledWith('rdp-preview-chip'));
    act(() => { releaseAt(60, 16); });
    await waitFor(() => expect(mocks.onDrop).toHaveBeenCalledTimes(1));
    expect((mocks.onDrop.mock.calls[0][0] as TabDropOutcome).cancelled).toBe(true);

    // Second gesture: release directly back on source strip without an extra move event.
    cleanup();
    mocks.closeWindowByLabel.mockClear();
    mocks.onDrop.mockClear();
    startAt(40, 16, 2);
    act(() => { mocks.cursor = { x: 50, y: 220 }; fireEvent.pointerMove(window, { pointerId: 2, clientX: 50, clientY: 220, buttons: 1, pointerType: 'mouse' }); });
    await waitFor(() => expect(mocks.createTearOff).toHaveBeenCalledTimes(2));
    act(() => { releaseAt(50, 16, 2); });
    await waitFor(() => expect(mocks.onDrop).toHaveBeenCalledTimes(1));
    const second = mocks.onDrop.mock.calls[0][0] as TabDropOutcome;
    expect(second.cancelled).toBe(true);
    expect(second.targetLabel).toBeNull();
  });

  it('merges directly into another window tab strip without expanding the preview chip', async () => {
    startAt(40, 16);
    act(() => { rectMove(700, 220); });
    mocks.findTarget.mockResolvedValue('main');
    act(() => { releaseAt(700, 220); });
    await waitFor(() => expect(mocks.onDrop).toHaveBeenCalledTimes(1));
    const outcome = mocks.onDrop.mock.calls[0][0] as TabDropOutcome;
    expect(outcome.targetLabel).toBe('main');
    expect(outcome.cancelled).toBe(false);
    expect(mocks.tempSetSize).not.toHaveBeenCalled();
  });

  it('does not cancel an active drag on window blur, supports Escape cancel and lost-button fallback', async () => {
    startAt(40, 16);
    act(() => { rectMove(80, 200); });
    act(() => { fireEvent.blur(window); });
    act(() => { fireEvent.keyDown(window, { key: 'Escape' }); });
    await waitFor(() => expect(mocks.onDrop).toHaveBeenCalledTimes(1));
    expect((mocks.onDrop.mock.calls[0][0] as TabDropOutcome).cancelled).toBe(true);

    // New gesture where pointerup is missed outside: buttons=0 pointermove finalizes cleanly.
    cleanup();
    mocks.onDrop.mockClear();
    startAt(40, 16, 5);
    act(() => {
      mocks.cursor = { x: 80, y: 220 };
      fireEvent.pointerMove(window, { pointerId: 5, clientX: 80, clientY: 220, buttons: 1, pointerType: 'mouse' });
    });
    act(() => {
      fireEvent.pointerMove(window, { pointerId: 5, clientX: 90, clientY: 240, buttons: 0, pointerType: 'mouse' });
    });
    await waitFor(() => expect(mocks.onDrop).toHaveBeenCalledTimes(1));
  });

  it('keeps horizontal movement inside strip band as reorder rather than tear-off', () => {
    function ReorderHarness() {
      const stripRef = useRef<HTMLDivElement>(null);
      const { onTabPointerDown } = useTabPointerDrag({
        stripRef,
        createTearOffWindow: mocks.createTearOff,
        onReorder: mocks.onReorder,
        onDrop: mocks.onDrop,
      });
      return (
        <div ref={(el) => {
          stripRef.current = el;
          if (el) el.getBoundingClientRect = () => ({ x: 0, y: 0, left: 0, top: 0, right: 420, bottom: 32, width: 420, height: 32, toJSON: () => ({}) } as DOMRect);
        }}>
          <div data-tab-key="tab-1" onPointerDown={(e) => onTabPointerDown(e, item)}><button data-tab-drag-handle="true">一</button></div>
          <div data-tab-key="tab-2" onPointerDown={(e) => onTabPointerDown(e, { ...item, key: 'tab-2' })}><button data-tab-drag-handle="true">二</button></div>
        </div>
      );
    }
    render(<ReorderHarness />);
    const nodes = document.querySelectorAll('[data-tab-key]');
    (nodes[0] as HTMLElement).getBoundingClientRect = () => ({ x: 0, y: 4, left: 0, top: 4, right: 100, bottom: 28, width: 100, height: 24, toJSON: () => ({}) } as DOMRect);
    (nodes[1] as HTMLElement).getBoundingClientRect = () => ({ x: 100, y: 4, left: 100, top: 4, right: 200, bottom: 28, width: 100, height: 24, toJSON: () => ({}) } as DOMRect);

    fireEvent.pointerDown(nodes[0], { button: 0, pointerId: 1, clientX: 20, clientY: 16 });
    act(() => { rectMove(180, 20); });
    expect(mocks.onReorder).toHaveBeenCalledWith('tab-1', 'tab-2');
    expect(mocks.createTearOff).not.toHaveBeenCalled();
  });
});
