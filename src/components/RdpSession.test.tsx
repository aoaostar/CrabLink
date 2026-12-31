import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { desktopApi, type Connection, type LocalSession } from '../api';
import RdpSession from './RdpSession';

class MockWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static instances: MockWebSocket[] = [];
  readonly url: string;
  readonly sent: Array<string | ArrayBuffer> = [];
  readyState = MockWebSocket.CONNECTING;
  binaryType = 'blob';
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;

  constructor(url: string) {
    this.url = url;
    MockWebSocket.instances.push(this);
  }

  send(data: string | ArrayBuffer) { this.sent.push(data); }
  close() { this.readyState = MockWebSocket.CLOSED; }
  open() { this.readyState = MockWebSocket.OPEN; this.onopen?.(new Event('open')); }
  message(data: string | ArrayBuffer) { this.onmessage?.(new MessageEvent('message', { data })); }
  emitClose() { this.onclose?.(new CloseEvent('close')); }
}

const connection: Connection = {
  id: 'connection-1', name: '测试服务器', protocol: 'rdp', host: '127.0.0.1', port: 3389,
  username: 'test', tags: [], description: '', has_password: false,
  server_key_fingerprint: null, width: 1280, height: 720, scale_factor: 100,
  dynamic_resolution: true, clipboard: true, last_used_at: null,
  created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
};

function ticket(id: string): LocalSession {
  return { id, url: `ws://127.0.0.1:9000/rdp/${id}` };
}

afterEach(() => {
  MockWebSocket.instances = [];
  vi.unstubAllGlobals();
});

describe('desktop RDP session lifecycle', () => {
  it('reuses a transient password for reconnect and ignores stale socket events', async () => {
    vi.stubGlobal('WebSocket', MockWebSocket);
    const prepare = vi.spyOn(desktopApi, 'prepareRdp')
      .mockResolvedValueOnce(ticket('ticket-1'))
      .mockResolvedValueOnce(ticket('ticket-2'));
    const stop = vi.spyOn(desktopApi, 'stopRdp').mockResolvedValue(undefined);
    const user = userEvent.setup();
    render(<RdpSession connection={connection} visible onClose={() => undefined} />);

    await user.type(screen.getByLabelText('桌面本次 RDP 密码'), 'CrabLink-Test-123');
    await user.click(screen.getByRole('button', { name: '开始 RDP 会话' }));
    await waitFor(() => expect(MockWebSocket.instances).toHaveLength(1));
    const first = MockWebSocket.instances[0];
    first.open();
    expect(JSON.parse(String(first.sent[0]))).toMatchObject({ type: 'start', password: 'CrabLink-Test-123' });
    first.message(JSON.stringify({ type: 'state', status: 'connected' }));
    await user.click(screen.getByRole('button', { name: '连接状态与快捷操作' }));
    expect(await screen.findByText('已连接')).toBeVisible();
    expect(screen.getByText('0 FPS')).toBeVisible();
    expect(screen.getByText('0.0 Mbps')).toBeVisible();

    await user.click(screen.getByRole('button', { name: '重新连接' }));
    await waitFor(() => expect(MockWebSocket.instances).toHaveLength(2));
    expect(stop).toHaveBeenCalledWith('ticket-1');
    const second = MockWebSocket.instances[1];
    second.open();
    expect(JSON.parse(String(second.sent[0]))).toMatchObject({ type: 'start', password: 'CrabLink-Test-123' });
    second.message(JSON.stringify({ type: 'state', status: 'connected' }));
    expect(await screen.findByText('已连接')).toBeVisible();

    first.message(JSON.stringify({ type: 'state', status: 'closed' }));
    first.emitClose();
    expect(screen.getByText('已连接')).toBeVisible();
    expect(prepare).toHaveBeenCalledTimes(2);

    second.message(JSON.stringify({ type: 'error', code: 'authentication_failed', message: '认证失败' }));
    second.message(JSON.stringify({ type: 'state', status: 'closed' }));
    expect(await screen.findByRole('heading', { name: '连接失败' })).toBeVisible();
    expect(screen.getAllByText('认证失败')).not.toHaveLength(0);
  });

  it('triggers reconnect from external reconnectNonce prop reusing transient password', async () => {
    vi.stubGlobal('WebSocket', MockWebSocket);
    const prepare = vi.spyOn(desktopApi, 'prepareRdp')
      .mockResolvedValueOnce(ticket('ext-ticket-1'))
      .mockResolvedValueOnce(ticket('ext-ticket-2'));
    const stop = vi.spyOn(desktopApi, 'stopRdp').mockResolvedValue(undefined);
    const user = userEvent.setup();
    const { rerender } = render(<RdpSession connection={connection} visible reconnectNonce={0} onClose={() => undefined} />);

    await user.type(screen.getByLabelText('桌面本次 RDP 密码'), 'ExtPass@123');
    await user.click(screen.getByRole('button', { name: '开始 RDP 会话' }));
    await waitFor(() => expect(MockWebSocket.instances).toHaveLength(1));
    MockWebSocket.instances[0].open();
    MockWebSocket.instances[0].message(JSON.stringify({ type: 'state', status: 'connected' }));

    rerender(<RdpSession connection={connection} visible reconnectNonce={1} onClose={() => undefined} />);
    await waitFor(() => expect(MockWebSocket.instances).toHaveLength(2));
    expect(prepare).toHaveBeenCalledTimes(2);
    expect(stop).toHaveBeenCalledWith('ext-ticket-1');
    MockWebSocket.instances[1].open();
    expect(JSON.parse(String(MockWebSocket.instances[1].sent[0]))).toMatchObject({ type: 'start', password: 'ExtPass@123' });
  });

  it('automatically starts a detached session with a saved credential', async () => {
    vi.stubGlobal('WebSocket', MockWebSocket);
    const prepare = vi.spyOn(desktopApi, 'prepareRdp').mockResolvedValue(ticket('detached-ticket'));
    render(<RdpSession connection={{ ...connection, has_password: true }} visible autoStart onClose={() => undefined} />);

    await waitFor(() => expect(prepare).toHaveBeenCalledWith('connection-1'));
    await waitFor(() => expect(MockWebSocket.instances).toHaveLength(1));
    const socket = MockWebSocket.instances[0];
    socket.open();
    expect(JSON.parse(String(socket.sent[0]))).toMatchObject({ type: 'start', width: 1280, height: 720 });
  });

  it('restricts local clipboard access to the visible session tab', async () => {
    vi.stubGlobal('WebSocket', MockWebSocket);
    vi.spyOn(desktopApi, 'prepareRdp').mockResolvedValue(ticket('ticket-1'));
    const readText = vi.spyOn(navigator.clipboard, 'readText').mockResolvedValue('local text');
    const writeText = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue(undefined);
    const { rerender } = render(<RdpSession connection={{ ...connection, has_password: true }} visible onClose={() => undefined} />);
    await waitFor(() => expect(MockWebSocket.instances).toHaveLength(1));
    const socket = MockWebSocket.instances[0];
    socket.open();
    socket.message(JSON.stringify({ type: 'state', status: 'connected' }));

    rerender(<RdpSession connection={{ ...connection, has_password: true }} visible={false} onClose={() => undefined} />);
    socket.message(JSON.stringify({ type: 'clipboard_text', text: 'hidden remote text' }));
    socket.message(JSON.stringify({ type: 'clipboard_read' }));
    expect(writeText).not.toHaveBeenCalled();
    expect(readText).not.toHaveBeenCalled();

    rerender(<RdpSession connection={{ ...connection, has_password: true }} visible onClose={() => undefined} />);
    socket.message(JSON.stringify({ type: 'clipboard_read' }));
    await waitFor(() => expect(readText).toHaveBeenCalled());
    socket.message(JSON.stringify({ type: 'clipboard_text', text: 'visible remote text' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('visible remote text'));
  });

  it('removes the toolbars and auto-connects saved credentials without a ready card', async () => {
    const prepare = vi.spyOn(desktopApi, 'prepareRdp').mockReturnValue(new Promise(() => undefined));
    const user = userEvent.setup();
    const { container } = render(<RdpSession connection={{ ...connection, has_password: true }} visible onClose={() => undefined} />);
    expect(container.querySelector('header')).toBeNull();
    expect(container.querySelector('footer')).toBeNull();
    expect(screen.queryByRole('button', { name: '开始 RDP 会话' })).toBeNull();
    expect(screen.queryByText('0 FPS')).toBeNull();

    await user.click(screen.getByRole('button', { name: '连接状态与快捷操作' }));
    expect(await screen.findByText('带宽')).toBeVisible();
    expect(screen.getByText('0.0 Mbps')).toBeVisible();
    expect(screen.getByLabelText('桌面缩放')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '发送剪贴板' })).toBeInTheDocument();
    expect(prepare).toHaveBeenCalledWith('connection-1');
  });

  it('confirms server certificates through the shadcn alert dialog', async () => {
    vi.stubGlobal('WebSocket', MockWebSocket);
    vi.spyOn(desktopApi, 'prepareRdp').mockResolvedValue(ticket('cert-ticket'));
    const user = userEvent.setup();
    render(<RdpSession connection={{ ...connection, has_password: true }} visible onClose={() => undefined} />);

    await waitFor(() => expect(MockWebSocket.instances).toHaveLength(1));
    const socket = MockWebSocket.instances[0];
    socket.open();
    socket.message(JSON.stringify({ type: 'certificate', fingerprint: 'AA:BB:CC', changed: false }));

    expect(await screen.findByRole('alertdialog')).toHaveTextContent('AA:BB:CC');
    await user.click(screen.getByRole('button', { name: '信任并继续' }));
    expect(JSON.parse(String(socket.sent[socket.sent.length - 1]))).toMatchObject({ type: 'certificate_decision', fingerprint: 'AA:BB:CC', accept: true });
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  });

  it('drags the signal button freely without opening the popover until clicked', async () => {
    render(<RdpSession connection={connection} visible onClose={() => undefined} />);
    const button = screen.getByRole('button', { name: '连接状态与快捷操作' });
    const anchor = screen.getByTestId('signal-button-anchor');
    const surface = anchor.parentElement as HTMLElement;

    expect(anchor).toHaveClass('right-3', 'bottom-3');

    Object.defineProperty(surface, 'clientWidth', { configurable: true, value: 800 });
    Object.defineProperty(surface, 'clientHeight', { configurable: true, value: 600 });
    Object.defineProperty(anchor, 'offsetWidth', { configurable: true, value: 36 });
    Object.defineProperty(anchor, 'offsetHeight', { configurable: true, value: 36 });
    surface.getBoundingClientRect = () => ({ x: 0, y: 0, left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600, toJSON: () => ({}) });
    button.getBoundingClientRect = () => ({ x: 752, y: 552, left: 752, top: 552, right: 788, bottom: 588, width: 36, height: 36, toJSON: () => ({}) });

    // Small movement below threshold counts as click, not drag.
    fireEvent.pointerDown(button, { button: 0, pointerId: 1, clientX: 770, clientY: 570 });
    fireEvent.pointerMove(button, { pointerId: 1, clientX: 771, clientY: 571 });
    fireEvent.pointerUp(button, { pointerId: 1, clientX: 771, clientY: 571 });
    expect(anchor).toHaveClass('right-3', 'bottom-3');

    // Drag from bottom-right to an arbitrary position.
    fireEvent.pointerDown(button, { button: 0, pointerId: 2, clientX: 770, clientY: 570 });
    fireEvent.pointerMove(button, { pointerId: 2, clientX: 200, clientY: 150 });
    expect(anchor.style.left).toBe('182px');
    expect(anchor.style.top).toBe('132px');
    fireEvent.pointerUp(button, { pointerId: 2, clientX: 200, clientY: 150 });

    // The click synthesized right after drag release must not toggle the popover.
    fireEvent.click(button);
    expect(button).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText('带宽')).toBeNull();

    // A subsequent normal click still opens the popover.
    await waitFor(() => expect(button).not.toHaveAttribute('aria-expanded', 'true'));
    fireEvent.click(button);
    expect(await screen.findByText('带宽')).toBeVisible();
    fireEvent.click(button);
    await waitFor(() => expect(button).toHaveAttribute('aria-expanded', 'false'));

    // Dragging far outside the session clamps to container edges (800 - 36 = 764, 600 - 36 = 564).
    fireEvent.pointerDown(button, { button: 0, pointerId: 3, clientX: 200, clientY: 150 });
    fireEvent.pointerMove(button, { pointerId: 3, clientX: -5000, clientY: 5000 });
    expect(anchor.style.left).toBe('0px');
    expect(anchor.style.top).toBe('564px');
    fireEvent.pointerUp(button, { pointerId: 3, clientX: -5000, clientY: 5000 });
  });
});
