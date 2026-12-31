import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AdoptSessionPayload } from './nativeDocking';

const mocks = vi.hoisted(() => ({
  notifyAdoptAck: vi.fn(),
  notifyAdoptReady: vi.fn(),
  notifyAdoptSession: vi.fn(),
  onAdoptAck: null as null | ((payload: { label: string; handoffId: string }) => void),
  onAdoptReady: null as null | ((payload: { label: string }) => void),
  onAdoptSession: null as null | ((payload: AdoptSessionPayload) => void),
  resolveAdoptListen: null as null | (() => void),
}));

vi.mock('./nativeWindow', () => ({
  currentNativeWindow: () => ({ label: 'self-window' }),
}));

vi.mock('./nativeDocking', () => ({
  notifyAdoptAck: mocks.notifyAdoptAck,
  notifyAdoptReady: mocks.notifyAdoptReady,
  notifyAdoptSession: mocks.notifyAdoptSession,
  onAdoptAckRequested: (handler: (payload: { label: string; handoffId: string }) => void) => {
    mocks.onAdoptAck = handler;
    return Promise.resolve(() => undefined);
  },
  onAdoptReadyRequested: (handler: (payload: { label: string }) => void) => {
    mocks.onAdoptReady = handler;
    return Promise.resolve(() => undefined);
  },
  onAdoptSessionRequested: (handler: (payload: AdoptSessionPayload) => void) => {
    mocks.onAdoptSession = handler;
    return new Promise<() => void>((resolve) => {
      mocks.resolveAdoptListen = () => resolve(() => undefined);
    });
  },
}));

import { AdoptHandoffCoordinator } from './adoptHandoff';

async function flushMicrotasks() {
  await Promise.resolve();
  await Promise.resolve();
}

describe('AdoptHandoffCoordinator', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    mocks.notifyAdoptAck.mockResolvedValue(undefined);
    mocks.notifyAdoptReady.mockResolvedValue(undefined);
    mocks.notifyAdoptSession.mockResolvedValue(undefined);
    mocks.onAdoptAck = null;
    mocks.onAdoptReady = null;
    mocks.onAdoptSession = null;
    mocks.resolveAdoptListen = null;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('keeps sending adopt until matching ack arrives and then stops retrying', async () => {
    const onAck = vi.fn();
    const coordinator = new AdoptHandoffCoordinator({ retryMs: 200, timeoutMs: 5000 });
    coordinator.start();
    await flushMicrotasks();

    const handoffId = coordinator.startSend({
      targetLabel: 'rdp-preview-1',
      connectionId: 'conn-1',
      sessionId: 'sess-1',
      onAck,
    });
    expect(handoffId).toBeTruthy();
    expect(mocks.notifyAdoptSession).toHaveBeenCalledTimes(1);
    expect(onAck).not.toHaveBeenCalled();

    // Ignores acks from a different window or wrong handoff id.
    mocks.onAdoptAck?.({ label: 'rdp-other', handoffId: handoffId! });
    expect(onAck).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(450);
    expect(mocks.notifyAdoptSession.mock.calls.length).toBeGreaterThanOrEqual(3);
    expect(onAck).not.toHaveBeenCalled();

    mocks.onAdoptAck?.({ label: 'rdp-preview-1', handoffId: handoffId! });
    expect(onAck).toHaveBeenCalledTimes(1);

    mocks.notifyAdoptSession.mockClear();
    await vi.advanceTimersByTimeAsync(2000);
    expect(mocks.notifyAdoptSession).not.toHaveBeenCalled();
    expect(onAck).toHaveBeenCalledTimes(1);
    coordinator.dispose();
  });

  it('resends immediately when preview announces adopt-ready and keeps source on timeout', async () => {
    const onAck = vi.fn();
    const onTimeout = vi.fn();
    const coordinator = new AdoptHandoffCoordinator({ retryMs: 5000, timeoutMs: 1200 });
    coordinator.start();
    await flushMicrotasks();

    const handoffId = coordinator.startSend({
      targetLabel: 'rdp-preview-slow',
      connectionId: 'conn-1',
      onAck,
      onTimeout,
    });

    // Simulate preview booting later and broadcasting readiness once its listener is registered.
    mocks.onAdoptReady?.({ label: 'rdp-preview-slow' });
    expect(mocks.notifyAdoptSession).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(1200);
    expect(onTimeout).toHaveBeenCalledTimes(1);
    expect(onAck).not.toHaveBeenCalled();

    // Late ack after timeout must not tear down the still-open source tab.
    mocks.onAdoptAck?.({ label: 'rdp-preview-slow', handoffId: handoffId! });
    expect(onAck).not.toHaveBeenCalled();
    coordinator.dispose();
  });

  it('announces ready only after adopt listener resolves, filters wrong targets and dedupes ack', async () => {
    const onReceiveAdopt = vi.fn().mockResolvedValue(true);
    const coordinator = new AdoptHandoffCoordinator({ onReceiveAdopt, announceMs: 500 });
    coordinator.start();
    await flushMicrotasks();
    expect(mocks.notifyAdoptReady).not.toHaveBeenCalled();

    mocks.resolveAdoptListen?.();
    await flushMicrotasks();
    expect(mocks.notifyAdoptReady).toHaveBeenCalledTimes(1);

    // Addressed to another preview window: ignored.
    await mocks.onAdoptSession?.({ connectionId: 'c1', sourceLabel: 'main', handoffId: 'h1', targetLabel: 'other-window' });
    expect(onReceiveAdopt).not.toHaveBeenCalled();

    // Addressed to this window: adopted once and acked back to source.
    const payload: AdoptSessionPayload = { connectionId: 'c1', sourceLabel: 'main', sessionId: 's1', handoffId: 'h2', targetLabel: 'self-window' };
    mocks.onAdoptSession?.(payload);
    await flushMicrotasks();
    expect(onReceiveAdopt).toHaveBeenCalledTimes(1);
    expect(mocks.notifyAdoptAck).toHaveBeenCalledWith('main', 'h2');

    // Duplicate delivery of same handoff re-acks without adopting twice.
    mocks.notifyAdoptAck.mockClear();
    mocks.onAdoptSession?.(payload);
    await flushMicrotasks();
    expect(onReceiveAdopt).toHaveBeenCalledTimes(1);
    expect(mocks.notifyAdoptAck).toHaveBeenCalledWith('main', 'h2');
    coordinator.dispose();
  });

  it('does not ack failed receive attempts so sender keeps retrying', async () => {
    const onReceiveAdopt = vi.fn()
      .mockRejectedValueOnce(new Error('db busy'))
      .mockResolvedValueOnce(true);
    const coordinator = new AdoptHandoffCoordinator({ onReceiveAdopt, retryMs: 100 });
    coordinator.start();
    await flushMicrotasks();
    mocks.resolveAdoptListen?.();
    await flushMicrotasks();

    const payload: AdoptSessionPayload = { connectionId: 'c1', sourceLabel: 'main', handoffId: 'h-fail' };
    mocks.onAdoptSession?.(payload);
    await flushMicrotasks();
    expect(onReceiveAdopt).toHaveBeenCalledTimes(1);
    expect(mocks.notifyAdoptAck).not.toHaveBeenCalled();

    // Retry from sender succeeds and produces ack.
    mocks.onAdoptSession?.(payload);
    await flushMicrotasks();
    expect(onReceiveAdopt).toHaveBeenCalledTimes(2);
    expect(mocks.notifyAdoptAck).toHaveBeenCalledWith('main', 'h-fail');
    coordinator.dispose();
  });
});
