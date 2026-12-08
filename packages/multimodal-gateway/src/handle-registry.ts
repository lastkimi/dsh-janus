import * as crypto from "node:crypto";
import {
  type AttachmentPayloadInput,
  type ImmutableAttachmentHandle,
  JanusDshError,
} from "@janus-dsh/shared-types";

export const DEFAULT_MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024; // 10 MiB

export const SUPPORTED_ATTACHMENT_MIME_TYPES = [
  "image/png",
  "image/jpeg",
  "image/webp",
  "application/pdf",
] as const;

const SUPPORTED_MIME_SET = new Set<string>(SUPPORTED_ATTACHMENT_MIME_TYPES);

export interface AttachmentHandleRegistryOptions {
  maxBytes?: number;
  nowMs?: () => number;
}

interface StoredAttachmentEntry {
  handle: ImmutableAttachmentHandle;
  bytes: Uint8Array;
}

function computeSha256Hex(bytes: Uint8Array): string {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function cloneBytes(bytes: Uint8Array): Uint8Array {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy;
}

export class AttachmentHandleRegistry {
  private readonly maxBytes: number;
  private readonly nowMs: () => number;
  private readonly entries = new Map<string, StoredAttachmentEntry>();

  constructor(options?: AttachmentHandleRegistryOptions) {
    const maxBytes = options?.maxBytes ?? DEFAULT_MAX_ATTACHMENT_BYTES;
    if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
      throw new JanusDshError(
        "INVALID_MAX_ATTACHMENT_BYTES",
        `maxBytes must be a positive finite number (got ${String(maxBytes)})`,
        { maxBytes },
      );
    }
    this.maxBytes = Math.floor(maxBytes);
    this.nowMs = options?.nowMs ?? (() => Date.now());
  }

  register(input: AttachmentPayloadInput): ImmutableAttachmentHandle {
    if (!SUPPORTED_MIME_SET.has(input.mimeType)) {
      throw new JanusDshError(
        "UNSUPPORTED_MIME_TYPE",
        `Unsupported attachment MIME type "${String(input.mimeType)}"`,
        { mimeType: input.mimeType, filename: input.filename },
      );
    }

    if (!(input.bytes instanceof Uint8Array)) {
      throw new JanusDshError(
        "INVALID_ATTACHMENT_PAYLOAD",
        `Attachment "${input.filename}" bytes must be a Uint8Array`,
        { filename: input.filename },
      );
    }

    if (input.bytes.byteLength === 0) {
      throw new JanusDshError(
        "EMPTY_ATTACHMENT",
        `Attachment "${input.filename}" cannot be empty (0 bytes)`,
        { filename: input.filename, mimeType: input.mimeType },
      );
    }

    if (input.bytes.byteLength > this.maxBytes) {
      throw new JanusDshError(
        "ATTACHMENT_TOO_LARGE",
        `Attachment "${input.filename}" (${input.bytes.byteLength} bytes) exceeds limit of ${this.maxBytes} bytes`,
        {
          filename: input.filename,
          byteLength: input.bytes.byteLength,
          maxBytes: this.maxBytes,
        },
      );
    }

    const storedBytes = cloneBytes(input.bytes);
    const sha256 = computeSha256Hex(storedBytes);

    let handleId = `att_${crypto.randomBytes(8).toString("hex")}`;
    while (this.entries.has(handleId)) {
      handleId = `att_${crypto.randomBytes(8).toString("hex")}`;
    }

    const handle: ImmutableAttachmentHandle = Object.freeze({
      handleId,
      filename: input.filename,
      mimeType: input.mimeType,
      byteLength: storedBytes.byteLength,
      sha256,
      source: input.source,
      createdAtMs: this.nowMs(),
    });

    this.entries.set(handleId, {
      handle,
      bytes: storedBytes,
    });

    return handle;
  }

  getHandle(handleId: string): ImmutableAttachmentHandle | undefined {
    return this.entries.get(handleId)?.handle;
  }

  readVerifiedBytes(handleId: string): Uint8Array {
    const entry = this.entries.get(handleId);
    if (!entry) {
      throw new JanusDshError(
        "HANDLE_NOT_FOUND",
        `Attachment handle "${handleId}" does not exist`,
        { handleId },
      );
    }

    const actualSha256 = computeSha256Hex(entry.bytes);
    if (
      actualSha256 !== entry.handle.sha256 ||
      entry.bytes.byteLength !== entry.handle.byteLength
    ) {
      throw new JanusDshError(
        "HANDLE_INTEGRITY_MISMATCH",
        `SHA-256 integrity verification failed for attachment handle "${handleId}"`,
        {
          handleId,
          expectedSha256: entry.handle.sha256,
          actualSha256,
          expectedByteLength: entry.handle.byteLength,
          actualByteLength: entry.bytes.byteLength,
        },
      );
    }

    return cloneBytes(entry.bytes);
  }

  listHandles(): ImmutableAttachmentHandle[] {
    return Array.from(this.entries.values(), (entry) => entry.handle);
  }

  corruptStoredBytesForTest(handleId: string, mutatedBytes: Uint8Array): void {
    const entry = this.entries.get(handleId);
    if (!entry) {
      throw new JanusDshError(
        "HANDLE_NOT_FOUND",
        `Attachment handle "${handleId}" does not exist`,
        { handleId },
      );
    }
    entry.bytes = cloneBytes(mutatedBytes);
  }
}
