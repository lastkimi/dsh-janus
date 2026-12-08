import * as crypto from "node:crypto";
import { JanusDshError, type WindowLease } from "@janus-dsh/shared-types";

export interface WindowMutexManagerOptions {
  nowMs?: () => number;
  defaultTtlMs?: number;
}

const DEFAULT_LEASE_TTL_MS = 30_000;

function cloneLease(lease: WindowLease): WindowLease {
  return {
    leaseToken: lease.leaseToken,
    windowId: lease.windowId,
    sessionId: lease.sessionId,
    acquiredAtMs: lease.acquiredAtMs,
    expiresAtMs: lease.expiresAtMs,
  };
}

export class WindowMutexManager {
  private readonly nowMs: () => number;
  private readonly defaultTtlMs: number;
  private readonly leases = new Map<string, WindowLease>();

  constructor(options?: WindowMutexManagerOptions) {
    this.nowMs = options?.nowMs ?? (() => Date.now());
    const ttl = options?.defaultTtlMs ?? DEFAULT_LEASE_TTL_MS;
    if (!Number.isFinite(ttl) || ttl <= 0) {
      throw new JanusDshError(
        "INVALID_LEASE_TTL",
        `Invalid default lease TTL (${String(ttl)}): must be a finite number > 0`,
        { ttlMs: ttl },
      );
    }
    this.defaultTtlMs = ttl;
  }

  acquire(windowId: string, sessionId: string, ttlMs?: number): WindowLease {
    if (!windowId || typeof windowId !== "string") {
      throw new JanusDshError("INVALID_WINDOW_ID", "windowId must be a non-empty string", {
        windowId,
      });
    }
    if (!sessionId || typeof sessionId !== "string") {
      throw new JanusDshError("INVALID_SESSION_ID", "sessionId must be a non-empty string", {
        sessionId,
      });
    }

    const effectiveTtl = ttlMs === undefined ? this.defaultTtlMs : ttlMs;
    if (typeof effectiveTtl !== "number" || !Number.isFinite(effectiveTtl) || effectiveTtl <= 0) {
      throw new JanusDshError(
        "INVALID_LEASE_TTL",
        `Invalid lease TTL (${String(effectiveTtl)}): must be a finite number > 0`,
        { windowId, sessionId, ttlMs: effectiveTtl },
      );
    }

    const now = this.nowMs();
    const existing = this.leases.get(windowId);

    if (existing) {
      if (now >= existing.expiresAtMs) {
        // Automatically reap expired lease
        this.leases.delete(windowId);
      } else if (existing.sessionId === sessionId) {
        // Re-entrant acquire by same session refreshes lease without conflict
        const refreshed: WindowLease = {
          leaseToken: existing.leaseToken,
          windowId,
          sessionId,
          acquiredAtMs: existing.acquiredAtMs,
          expiresAtMs: now + effectiveTtl,
        };
        this.leases.set(windowId, refreshed);
        return cloneLease(refreshed);
      } else {
        throw new JanusDshError(
          "WINDOW_LOCK_CONFLICT",
          `Window "${windowId}" is locked by session "${existing.sessionId}" until ${existing.expiresAtMs}`,
          {
            windowId,
            requestedSessionId: sessionId,
            holdingSessionId: existing.sessionId,
            expiresAtMs: existing.expiresAtMs,
          },
        );
      }
    }

    const lease: WindowLease = {
      leaseToken: `lease_${crypto.randomBytes(12).toString("hex")}`,
      windowId,
      sessionId,
      acquiredAtMs: now,
      expiresAtMs: now + effectiveTtl,
    };
    this.leases.set(windowId, lease);
    return cloneLease(lease);
  }

  release(windowId: string, sessionId: string, leaseToken: string): void {
    const existing = this.leases.get(windowId);
    if (!existing) {
      throw new JanusDshError(
        "LOCK_NOT_FOUND",
        `No lease found for window "${windowId}"`,
        { windowId, sessionId },
      );
    }

    if (existing.sessionId !== sessionId || existing.leaseToken !== leaseToken) {
      throw new JanusDshError(
        "LOCK_OWNERSHIP_MISMATCH",
        `Session "${sessionId}" with provided leaseToken does not own lock on window "${windowId}"`,
        {
          windowId,
          sessionId,
          expectedSessionId: existing.sessionId,
        },
      );
    }

    const now = this.nowMs();
    if (now >= existing.expiresAtMs) {
      this.leases.delete(windowId);
      throw new JanusDshError(
        "LOCK_EXPIRED",
        `Lease for window "${windowId}" expired at ${existing.expiresAtMs} (now=${now})`,
        { windowId, sessionId, expiresAtMs: existing.expiresAtMs, nowMs: now },
      );
    }

    this.leases.delete(windowId);
  }

  isLocked(windowId: string): boolean {
    const existing = this.leases.get(windowId);
    if (!existing) {
      return false;
    }
    return this.nowMs() < existing.expiresAtMs;
  }

  getActiveLease(windowId: string): WindowLease | undefined {
    const existing = this.leases.get(windowId);
    if (!existing) {
      return undefined;
    }
    if (this.nowMs() >= existing.expiresAtMs) {
      return undefined;
    }
    return cloneLease(existing);
  }
}
