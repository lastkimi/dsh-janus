import * as crypto from "node:crypto";
import {
  type CuaWindowState,
  JanusDshError,
  type WindowStateSnapshot,
} from "@janus-dsh/shared-types";

export interface StateSnapshotManagerOptions {
  nowMs?: () => number;
}

export function deepCloneWindowState(state: CuaWindowState): CuaWindowState {
  return structuredClone(state);
}

function canonicalizeValue(value: unknown): string {
  if (value === null || typeof value !== "object") {
    const encoded = JSON.stringify(value);
    return encoded === undefined ? "null" : encoded;
  }

  if (Array.isArray(value)) {
    const items = value.map((item) =>
      item === undefined ? "null" : canonicalizeValue(item),
    );
    return `[${items.join(",")}]`;
  }

  const record = value as Record<string, unknown>;
  const sortedKeys = Object.keys(record).sort();
  const pairs: string[] = [];
  for (const key of sortedKeys) {
    const val = record[key];
    if (val === undefined) {
      continue;
    }
    pairs.push(`${JSON.stringify(key)}:${canonicalizeValue(val)}`);
  }
  return `{${pairs.join(",")}}`;
}

export function computeCanonicalStateHash(state: CuaWindowState): string {
  const canonical = canonicalizeValue(state);
  return crypto.createHash("sha256").update(canonical, "utf8").digest("hex");
}

function cloneSnapshot(snapshot: WindowStateSnapshot): WindowStateSnapshot {
  return {
    snapshotId: snapshot.snapshotId,
    windowId: snapshot.windowId,
    sessionId: snapshot.sessionId,
    capturedAtMs: snapshot.capturedAtMs,
    state: deepCloneWindowState(snapshot.state),
    stateHash: snapshot.stateHash,
  };
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    value !== null &&
    (typeof value === "object" || typeof value === "function") &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

export class StateSnapshotManager {
  private readonly nowMs: () => number;
  private readonly snapshots = new Map<string, WindowStateSnapshot>();

  constructor(options?: StateSnapshotManagerOptions) {
    this.nowMs = options?.nowMs ?? (() => Date.now());
  }

  capture(windowId: string, sessionId: string, state: CuaWindowState): WindowStateSnapshot {
    const clonedState = deepCloneWindowState(state);
    const stateHash = computeCanonicalStateHash(clonedState);
    const snapshot: WindowStateSnapshot = {
      snapshotId: `snap_${crypto.randomBytes(10).toString("hex")}`,
      windowId,
      sessionId,
      capturedAtMs: this.nowMs(),
      state: clonedState,
      stateHash,
    };
    this.snapshots.set(snapshot.snapshotId, snapshot);
    return cloneSnapshot(snapshot);
  }

  getSnapshot(snapshotId: string): WindowStateSnapshot | undefined {
    const snapshot = this.snapshots.get(snapshotId);
    return snapshot ? cloneSnapshot(snapshot) : undefined;
  }

  rollback(
    snapshotId: string,
    applyFn: (restoredState: CuaWindowState) => void,
  ): WindowStateSnapshot;
  rollback(
    snapshotId: string,
    applyFn: (restoredState: CuaWindowState) => Promise<void>,
  ): Promise<WindowStateSnapshot>;
  rollback(
    snapshotId: string,
    applyFn: (restoredState: CuaWindowState) => void | Promise<void>,
  ): WindowStateSnapshot | Promise<WindowStateSnapshot>;
  rollback(
    snapshotId: string,
    applyFn: (restoredState: CuaWindowState) => void | Promise<void>,
  ): WindowStateSnapshot | Promise<WindowStateSnapshot> {
    const snapshot = this.snapshots.get(snapshotId);
    if (!snapshot) {
      throw new JanusDshError(
        "SNAPSHOT_NOT_FOUND",
        `Snapshot "${snapshotId}" does not exist`,
        { snapshotId },
      );
    }

    const restoredForApply = deepCloneWindowState(snapshot.state);
    let result: void | Promise<void>;
    try {
      result = applyFn(restoredForApply);
    } catch (err) {
      throw new JanusDshError(
        "ROLLBACK_FAILED",
        `Failed to apply rollback for snapshot "${snapshotId}": ${
          err instanceof Error ? err.message : String(err)
        }`,
        { snapshotId, windowId: snapshot.windowId },
      );
    }

    if (isPromiseLike(result)) {
      return result.then(
        () => cloneSnapshot(snapshot),
        (err) => {
          throw new JanusDshError(
            "ROLLBACK_FAILED",
            `Failed to apply rollback for snapshot "${snapshotId}": ${
              err instanceof Error ? err.message : String(err)
            }`,
            { snapshotId, windowId: snapshot.windowId },
          );
        },
      );
    }

    return cloneSnapshot(snapshot);
  }
}
