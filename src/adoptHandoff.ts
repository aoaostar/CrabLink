import {
  notifyAdoptAck,
  notifyAdoptReady,
  notifyAdoptSession,
  onAdoptAckRequested,
  onAdoptReadyRequested,
  onAdoptSessionRequested,
  type AdoptSessionPayload,
} from './nativeDocking';
import { currentNativeWindow } from './nativeWindow';

export interface OutgoingAdoptOptions {
  targetLabel: string;
  connectionId: string;
  sessionId?: string;
  /** Removes the source tab locally without stopping the backend RDP session. */
  onAck: () => void;
  /** Keeps the source tab alive when the target never acknowledged the handoff. */
  onTimeout?: () => void;
  retryMs?: number;
  timeoutMs?: number;
}

interface PendingOutgoing {
  handoffId: string;
  targetLabel: string;
  connectionId: string;
  sessionId?: string;
  retryTimer: ReturnType<typeof setInterval>;
  deadlineTimer: ReturnType<typeof setTimeout>;
  onAck: () => void;
  onTimeout?: () => void;
}

export interface AdoptHandoffCoordinatorOptions {
  /** Handles an incoming adopt request; resolves true once the tab is committed locally. */
  onReceiveAdopt?: (payload: AdoptSessionPayload) => Promise<boolean>;
  retryMs?: number;
  timeoutMs?: number;
  announceMs?: number;
  announceCount?: number;
}

const DEFAULT_RETRY_MS = 400;
const DEFAULT_TIMEOUT_MS = 15000;
const DEFAULT_ANNOUNCE_MS = 500;
const DEFAULT_ANNOUNCE_COUNT = 60;

/**
 * Reliable cross-window session handoff:
 * - Preview window announces `adopt-ready` after its listener is registered (and periodically
 *   until adopted), closing the window-boot listener race.
 * - Source window resends `adopt` on a timer and immediately on each `adopt-ready`, and only
 *   removes its local source tab after receiving `adopt-ack`. Until then the original RDP
 *   WebSocket stays connected, so the session never drops due to a missed event.
 */
export class AdoptHandoffCoordinator {
  private readonly options: AdoptHandoffCoordinatorOptions;
  private disposed = false;
  private adopted = false;
  private readonly outgoing = new Map<string, PendingOutgoing>();
  private readonly outgoingByTarget = new Map<string, string>();
  private readonly handledIncoming = new Set<string>();
  private readonly inFlightIncoming = new Set<string>();
  private unlisteners: Array<() => void> = [];
  private announceTimer: ReturnType<typeof setInterval> | null = null;

  constructor(options: AdoptHandoffCoordinatorOptions = {}) {
    this.options = options;
  }

  start(): void {
    if (!currentNativeWindow()) return;

    void onAdoptAckRequested((payload) => {
      if (!this.disposed && payload) this.handleAck(payload.handoffId, payload.label);
    }).then((cleanup) => {
      if (this.disposed) cleanup();
      else this.unlisteners.push(cleanup);
    }).catch(() => undefined);

    void onAdoptReadyRequested((payload) => {
      if (!this.disposed && payload) this.resendToTarget(payload.label);
    }).then((cleanup) => {
      if (this.disposed) cleanup();
      else this.unlisteners.push(cleanup);
    }).catch(() => undefined);

    if (this.options.onReceiveAdopt) {
      void onAdoptSessionRequested((payload) => {
        if (!this.disposed && payload) void this.handleIncoming(payload);
      }).then((cleanup) => {
        if (this.disposed) { cleanup(); return; }
        this.unlisteners.push(cleanup);
        // `listen` IPC has resolved: listeners are live in Rust now.
        this.announceReady();
      }).catch(() => undefined);
    }
  }

  startSend(options: OutgoingAdoptOptions): string | null {
    if (this.disposed) return null;
    const handoffId = crypto.randomUUID();
    const record: PendingOutgoing = {
      handoffId,
      targetLabel: options.targetLabel,
      connectionId: options.connectionId,
      ...(options.sessionId ? { sessionId: options.sessionId } : {}),
      retryTimer: setInterval(() => { this.sendOnce(handoffId); }, options.retryMs ?? this.options.retryMs ?? DEFAULT_RETRY_MS),
      deadlineTimer: setTimeout(() => { this.expireOutgoing(handoffId); }, options.timeoutMs ?? this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS),
      onAck: options.onAck,
      ...(options.onTimeout ? { onTimeout: options.onTimeout } : {}),
    };
    this.outgoing.set(handoffId, record);
    this.outgoingByTarget.set(options.targetLabel, handoffId);
    this.sendOnce(handoffId);
    return handoffId;
  }

  dispose(): void {
    this.disposed = true;
    if (this.announceTimer !== null) { clearInterval(this.announceTimer); this.announceTimer = null; }
    for (const record of this.outgoing.values()) {
      clearInterval(record.retryTimer);
      clearTimeout(record.deadlineTimer);
    }
    this.outgoing.clear();
    this.outgoingByTarget.clear();
    for (const unlisten of this.unlisteners) unlisten();
    this.unlisteners = [];
  }

  private sendOnce(handoffId: string): void {
    const record = this.outgoing.get(handoffId);
    if (!record || this.disposed) return;
    void notifyAdoptSession(record.targetLabel, record.connectionId, record.sessionId, record.handoffId).catch(() => undefined);
  }

  private resendToTarget(targetLabel: string): void {
    const handoffId = this.outgoingByTarget.get(targetLabel);
    if (!handoffId) return;
    this.sendOnce(handoffId);
  }

  private handleAck(handoffId: string, sourceLabel: string): void {
    if (!handoffId) return;
    const record = this.outgoing.get(handoffId);
    if (!record || record.targetLabel !== sourceLabel) return;
    clearInterval(record.retryTimer);
    clearTimeout(record.deadlineTimer);
    this.outgoing.delete(handoffId);
    if (this.outgoingByTarget.get(record.targetLabel) === handoffId) {
      this.outgoingByTarget.delete(record.targetLabel);
    }
    record.onAck();
  }

  private expireOutgoing(handoffId: string): void {
    const record = this.outgoing.get(handoffId);
    if (!record) return;
    clearInterval(record.retryTimer);
    clearTimeout(record.deadlineTimer);
    this.outgoing.delete(handoffId);
    if (this.outgoingByTarget.get(record.targetLabel) === handoffId) {
      this.outgoingByTarget.delete(record.targetLabel);
    }
    record.onTimeout?.();
  }

  private announceReady(): void {
    if (this.disposed || this.adopted) {
      if (this.announceTimer !== null) { clearInterval(this.announceTimer); this.announceTimer = null; }
      return;
    }
    void notifyAdoptReady().catch(() => undefined);
    if (this.announceTimer === null) {
      const maxCount = this.options.announceCount ?? DEFAULT_ANNOUNCE_COUNT;
      let count = 1;
      this.announceTimer = setInterval(() => {
        if (this.disposed || this.adopted || count >= maxCount) {
          if (this.announceTimer !== null) { clearInterval(this.announceTimer); this.announceTimer = null; }
          return;
        }
        count += 1;
        void notifyAdoptReady().catch(() => undefined);
      }, this.options.announceMs ?? DEFAULT_ANNOUNCE_MS);
    }
  }

  private async handleIncoming(payload: AdoptSessionPayload): Promise<void> {
    const selfLabel = currentNativeWindow()?.label;
    if (payload.targetLabel && selfLabel && payload.targetLabel !== selfLabel) return;
    if (this.adopted) {
      // Already adopted a tab in this window; only repeat acks for duplicates of that handoff.
      if (payload.handoffId && this.handledIncoming.has(payload.handoffId)) {
        await notifyAdoptAck(payload.sourceLabel, payload.handoffId).catch(() => undefined);
      }
      return;
    }
    if (payload.handoffId) {
      if (this.inFlightIncoming.has(payload.handoffId)) return;
      this.inFlightIncoming.add(payload.handoffId);
    }
    try {
      const ok = await this.options.onReceiveAdopt?.(payload);
      if (!ok || this.disposed) return;
      this.adopted = true;
      if (this.announceTimer !== null) { clearInterval(this.announceTimer); this.announceTimer = null; }
      if (payload.handoffId) {
        this.handledIncoming.add(payload.handoffId);
        await notifyAdoptAck(payload.sourceLabel, payload.handoffId).catch(() => undefined);
      }
    } catch {
      // Failed to load connection locally; do not ack so the source keeps retrying.
    } finally {
      if (payload.handoffId) this.inFlightIncoming.delete(payload.handoffId);
    }
  }
}
