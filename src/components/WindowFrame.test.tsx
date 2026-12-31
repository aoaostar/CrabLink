import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useRef } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import SessionTabBar from './SessionTabBar';
import WindowFrame from './WindowFrame';

const pinState = vi.hoisted(() => ({ value: false }));
const nativeWindowMock = vi.hoisted(() => ({
  startDragging: vi.fn(() => Promise.resolve()),
  toggleMaximize: vi.fn(() => Promise.resolve()),
  setFullscreen: vi.fn(() => Promise.resolve()),
  setAlwaysOnTop: vi.fn((next: boolean) => { pinState.value = next; return Promise.resolve(); }),
  isAlwaysOnTop: vi.fn(() => Promise.resolve(pinState.value)),
  isMaximized: vi.fn(() => Promise.resolve(false)),
  isFullscreen: vi.fn(() => Promise.resolve(false)),
  onResized: vi.fn(() => Promise.resolve(() => undefined)),
}));

vi.mock('../nativeWindow', () => ({
  currentNativeWindow: () => nativeWindowMock,
}));

describe('WindowFrame session header and fullscreen behavior', () => {
  it('renders a single compact 36px header in tab mode', () => {
    const { container } = render(<WindowFrame title="远程会话" tab={<div data-testid="session-tabs">tabs</div>}><main>content</main></WindowFrame>);
    const headers = container.querySelectorAll('header');
    expect(headers).toHaveLength(1);
    expect(headers[0].className).toContain('h-9');
    expect(screen.getByTestId('session-tabs')).toBeInTheDocument();
    expect(screen.queryByText('远程会话')).toBeNull();
  });

  it('auto-hides the tab bar in fullscreen and reveals it via the top hot zone', () => {
    render(<WindowFrame title="远程会话" tab={<div>session tab</div>}><main>content</main></WindowFrame>);
    expect(screen.getByText('session tab')).toBeInTheDocument();

    const originalDescriptor = Object.getOwnPropertyDescriptor(Document.prototype, 'fullscreenElement')
      ?? Object.getOwnPropertyDescriptor(document, 'fullscreenElement');
    let fakeElement: Element | null = document.body;
    try {
      Object.defineProperty(document, 'fullscreenElement', { configurable: true, get: () => fakeElement });
      fireEvent(document, new Event('fullscreenchange'));

      expect(screen.queryByText('session tab')).toBeNull();
      expect(screen.getByTestId('fullscreen-top-hotzone')).toBeInTheDocument();

      fireEvent.mouseEnter(screen.getByTestId('fullscreen-top-hotzone'));
      expect(screen.getByText('session tab')).toBeInTheDocument();

      fakeElement = null;
      fireEvent(document, new Event('fullscreenchange'));
      expect(screen.getByText('session tab')).toBeInTheDocument();
    } finally {
      if (originalDescriptor) Object.defineProperty(document, 'fullscreenElement', originalDescriptor);
    }
  });

  describe('native window dragging in the tab strip', () => {
    function TabStripWindow() {
      const stripRef = useRef<HTMLDivElement>(null);
      return (
        <WindowFrame
          title="独立会话"
          tab={(
            <SessionTabBar
              variant="detached"
              tabs={[
                { key: 'tab-1', connectionId: 'c1', label: '服务器一', connected: true },
                { key: 'tab-2', connectionId: 'c2', label: '服务器二', connected: true },
              ]}
              activeKey="tab-1"
              stripRef={stripRef}
              onTabPointerDown={() => undefined}
              onSelect={() => undefined}
              onClose={() => undefined}
              onOpenConnection={() => undefined}
            />
          )}
        >
          <main>content</main>
        </WindowFrame>
      );
    }

    afterEach(() => {
      nativeWindowMock.startDragging.mockClear();
      nativeWindowMock.toggleMaximize.mockClear();
    });

    it('defers native dragging until pointer moves past threshold, allowing double-click maximize on blank space', () => {
      render(<TabStripWindow />);
      const strip = screen.getByLabelText('独立会话标签');

      // Press without movement does NOT enter native drag loop; double-click maximizes cleanly.
      fireEvent.pointerDown(strip, { button: 0, clientX: 200, clientY: 12 });
      expect(nativeWindowMock.startDragging).not.toHaveBeenCalled();
      fireEvent.pointerUp(strip, { button: 0, clientX: 200, clientY: 12 });
      fireEvent.doubleClick(strip);
      expect(nativeWindowMock.toggleMaximize).toHaveBeenCalledTimes(1);
      expect(nativeWindowMock.startDragging).not.toHaveBeenCalled();

      // Small sub-threshold movement also stays a click.
      fireEvent.pointerDown(strip, { button: 0, clientX: 200, clientY: 12 });
      fireEvent.pointerMove(window, { clientX: 203, clientY: 13 });
      expect(nativeWindowMock.startDragging).not.toHaveBeenCalled();
      fireEvent.pointerUp(window, { button: 0 });

      // Movement past 5px starts native window drag once.
      fireEvent.pointerDown(strip, { button: 0, clientX: 200, clientY: 12 });
      fireEvent.pointerMove(window, { clientX: 214, clientY: 26 });
      fireEvent.pointerMove(window, { clientX: 230, clientY: 30 });
      expect(nativeWindowMock.startDragging).toHaveBeenCalledTimes(1);

      const tab = document.querySelector('[data-tab-key="tab-1"]') as HTMLElement;
      fireEvent.pointerDown(tab, { button: 0, clientX: 50, clientY: 12 });
      fireEvent.pointerMove(window, { clientX: 90, clientY: 12 });
      fireEvent.pointerDown(screen.getByRole('button', { name: '服务器一' }), { button: 0, clientX: 50, clientY: 12 });
      fireEvent.pointerDown(screen.getByRole('button', { name: '窗口置顶' }), { button: 0 });
      expect(nativeWindowMock.startDragging).toHaveBeenCalledTimes(1);
    });
  });

  it('hides fullscreen button when showFullscreenButton is false (main window) while keeping pin button', () => {
    render(<WindowFrame title="连接管理" showFullscreenButton={false}><main>content</main></WindowFrame>);
    expect(screen.queryByRole('button', { name: '窗口全屏' })).toBeNull();
    expect(screen.getByRole('button', { name: '窗口置顶' })).toBeInTheDocument();

    render(<WindowFrame title="会话窗口"><main>session</main></WindowFrame>);
    expect(screen.getAllByRole('button', { name: '窗口全屏' })).toHaveLength(1);
  });

  it('toggles always-on-top and fullscreen from header buttons', async () => {
    pinState.value = false;
    nativeWindowMock.setAlwaysOnTop.mockClear();
    nativeWindowMock.setFullscreen.mockClear();
    render(<WindowFrame title="远程会话"><main>content</main></WindowFrame>);

    const pinButton = screen.getByRole('button', { name: '窗口置顶' });
    fireEvent.click(pinButton);
    expect(nativeWindowMock.setAlwaysOnTop).toHaveBeenCalledWith(true);

    fireEvent.click(screen.getByRole('button', { name: '窗口全屏' }));
    await waitFor(() => expect(nativeWindowMock.setFullscreen).toHaveBeenCalledWith(true));
  });
});
