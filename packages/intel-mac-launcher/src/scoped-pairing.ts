import * as crypto from "node:crypto";
import {
  JanusDshError,
  type PairingChallengeRequest,
  type PairingChallengeResult,
  type PairingExchangeResult,
  type PairingScope,
  type ScopedPairingTokenClaims,
} from "@janus-dsh/shared-types";

export const ALLOWED_PAIRING_SCOPES: readonly PairingScope[] = [
  "cua:read",
  "cua:execute",
  "mcp:status",
  "mcp:invoke",
  "session:read",
  "vision:attach",
] as const;

export const MIN_PAIRING_TTL_SECONDS = 30;
export const MAX_PAIRING_TTL_SECONDS = 3600;
export const DEFAULT_PAIRING_TTL_SECONDS = 300;

const ALLOWED_SCOPE_SET = new Set<string>(ALLOWED_PAIRING_SCOPES);

const FORBIDDEN_SCOPE_EXACT = new Set<string>([
  "*",
  "credentials:read",
  "secrets:read",
  "admin:*",
  "credentials:*",
  "secrets:*",
]);

const FORBIDDEN_SCOPE_PREFIXES = ["credentials:", "secrets:", "admin:"] as const;

const TOKEN_PREFIX = "jdp_";
const MAX_LEAK_INSPECTION_DEPTH = 16;

interface StoredPairingChallenge {
  code: string;
  clientId: string;
  origin: string;
  scopes: PairingScope[];
  issuedAtSec: number;
  expiresAtSec: number;
  ttlSeconds: number;
  used: boolean;
}

export interface ScopedPairingManagerOptions {
  hmacSecret?: string | Uint8Array;
  nowSec?: () => number;
  defaultTtlSeconds?: number;
}

function isForbiddenScope(scope: string): boolean {
  const normalized = scope.trim().toLowerCase();
  if (FORBIDDEN_SCOPE_EXACT.has(normalized) || normalized.includes("*")) {
    return true;
  }
  return FORBIDDEN_SCOPE_PREFIXES.some((prefix) => normalized.startsWith(prefix));
}

function validateAndNormalizeScopes(scopes: unknown): PairingScope[] {
  if (!Array.isArray(scopes) || scopes.length === 0) {
    throw new JanusDshError(
      "INVALID_PAIRING_SCOPE",
      "Pairing request must specify at least one valid scope.",
      { scopes },
    );
  }

  const deduped: PairingScope[] = [];
  const seen = new Set<string>();

  for (const rawScope of scopes) {
    if (typeof rawScope !== "string" || rawScope.trim().length === 0) {
      throw new JanusDshError(
        "INVALID_PAIRING_SCOPE",
        "Pairing scope must be a non-empty string.",
        { scope: rawScope },
      );
    }

    const scope = rawScope.trim();

    if (isForbiddenScope(scope)) {
      throw new JanusDshError(
        "FORBIDDEN_PAIRING_SCOPE",
        `Forbidden high-privilege or wildcard pairing scope "${scope}".`,
        { scope },
      );
    }

    if (!ALLOWED_SCOPE_SET.has(scope)) {
      throw new JanusDshError(
        "INVALID_PAIRING_SCOPE",
        `Unknown pairing scope "${scope}".`,
        { scope },
      );
    }

    if (!seen.has(scope)) {
      seen.add(scope);
      deduped.push(scope as PairingScope);
    }
  }

  return deduped;
}

function validatePairingOrigin(origin: unknown): string {
  if (typeof origin !== "string" || origin.trim().length === 0) {
    throw new JanusDshError(
      "INVALID_PAIRING_ORIGIN",
      "Pairing origin must be a non-empty loopback or local IDE origin.",
      { origin },
    );
  }

  const trimmed = origin.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new JanusDshError(
      "INVALID_PAIRING_ORIGIN",
      `Malformed pairing origin "${trimmed}".`,
      { origin: trimmed },
    );
  }

  if (parsed.username || parsed.password) {
    throw new JanusDshError(
      "INVALID_PAIRING_ORIGIN",
      `Pairing origin "${trimmed}" must not embed credentials.`,
      { origin: trimmed },
    );
  }

  const protocol = parsed.protocol.toLowerCase();
  const hostname = parsed.hostname.toLowerCase();

  if (protocol === "http:") {
    if (hostname === "127.0.0.1" || hostname === "localhost" || hostname === "[::1]" || hostname === "::1") {
      return parsed.origin;
    }
    throw new JanusDshError(
      "INVALID_PAIRING_ORIGIN",
      `HTTP pairing origin "${trimmed}" must target loopback (127.0.0.1, localhost, or [::1]).`,
      { origin: trimmed },
    );
  }

  if (protocol === "vscode:") {
    if (hostname.length === 0) {
      throw new JanusDshError(
        "INVALID_PAIRING_ORIGIN",
        `Local IDE origin "${trimmed}" requires an extension/workspace identifier.`,
        { origin: trimmed },
      );
    }
    return trimmed;
  }

  if (protocol === "dsh:") {
    if (hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]" || hostname === "::1") {
      return trimmed;
    }
    throw new JanusDshError(
      "INVALID_PAIRING_ORIGIN",
      `DSH scheme pairing origin "${trimmed}" must target localhost.`,
      { origin: trimmed },
    );
  }

  throw new JanusDshError(
    "INVALID_PAIRING_ORIGIN",
    `Disallowed pairing origin scheme "${parsed.protocol}" in "${trimmed}".`,
    { origin: trimmed },
  );
}

function validateTtlSeconds(ttl: unknown): number {
  if (typeof ttl !== "number" || !Number.isFinite(ttl) || !Number.isInteger(ttl)) {
    throw new JanusDshError(
      "INVALID_PAIRING_TTL",
      `Pairing TTL must be an integer between ${MIN_PAIRING_TTL_SECONDS} and ${MAX_PAIRING_TTL_SECONDS} seconds.`,
      { ttlSeconds: ttl },
    );
  }
  if (ttl < MIN_PAIRING_TTL_SECONDS || ttl > MAX_PAIRING_TTL_SECONDS) {
    throw new JanusDshError(
      "INVALID_PAIRING_TTL",
      `Pairing TTL ${ttl}s is outside allowed bounds [${MIN_PAIRING_TTL_SECONDS}, ${MAX_PAIRING_TTL_SECONDS}].`,
      { ttlSeconds: ttl },
    );
  }
  return ttl;
}

function detectCredentialLeakPattern(text: string): string | null {
  if (/(?:^|[^a-zA-Z0-9_])sk-[a-zA-Z0-9_-]*/.test(text)) {
    return "sk-";
  }
  if (/DEEPSEEK_API_KEY/i.test(text)) {
    return "DEEPSEEK_API_KEY";
  }
  if (/\.credentials\.yaml/i.test(text)) {
    return ".credentials.yaml";
  }
  if (/\bapi[_-]?key\b/i.test(text) || /apiKey/.test(text)) {
    return "apiKey";
  }
  return null;
}

function inspectForCredentialLeak(
  value: unknown,
  seen: WeakSet<object>,
  depth: number,
  pathHint: string,
): void {
  if (depth > MAX_LEAK_INSPECTION_DEPTH || value === null || value === undefined) {
    return;
  }

  if (typeof value === "string") {
    const match = detectCredentialLeakPattern(value);
    if (match !== null) {
      throw new JanusDshError(
        "CREDENTIAL_LEAK_DETECTED",
        `Credential pattern "${match}" detected in ${pathHint}.`,
        { path: pathHint, pattern: match },
      );
    }
    return;
  }

  if (typeof value !== "object") {
    return;
  }

  if (seen.has(value)) {
    return;
  }
  seen.add(value);

  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      inspectForCredentialLeak(value[i], seen, depth + 1, `${pathHint}[${i}]`);
    }
    return;
  }

  if (value instanceof Uint8Array) {
    const decoded = new TextDecoder().decode(value);
    const match = detectCredentialLeakPattern(decoded);
    if (match !== null) {
      throw new JanusDshError(
        "CREDENTIAL_LEAK_DETECTED",
        `Credential pattern "${match}" detected in binary payload at ${pathHint}.`,
        { path: pathHint, pattern: match },
      );
    }
    return;
  }

  for (const [key, entryValue] of Object.entries(value as Record<string, unknown>)) {
    const keyMatch = detectCredentialLeakPattern(key);
    if (keyMatch !== null) {
      throw new JanusDshError(
        "CREDENTIAL_LEAK_DETECTED",
        `Credential key pattern "${keyMatch}" detected at ${pathHint}.${key}.`,
        { path: `${pathHint}.${key}`, pattern: keyMatch },
      );
    }
    inspectForCredentialLeak(entryValue, seen, depth + 1, `${pathHint}.${key}`);
  }
}

export class ScopedPairingManager {
  private readonly hmacKey: Buffer;
  private readonly nowSec: () => number;
  private readonly defaultTtlSeconds: number;
  private readonly challenges = new Map<string, StoredPairingChallenge>();
  private readonly revokedJtis = new Set<string>();

  constructor(options: ScopedPairingManagerOptions = {}) {
    if (options.hmacSecret === undefined) {
      this.hmacKey = crypto.randomBytes(32);
    } else if (typeof options.hmacSecret === "string") {
      if (options.hmacSecret.length === 0) {
        throw new JanusDshError(
          "INVALID_HMAC_SECRET",
          "HMAC secret must not be empty.",
        );
      }
      this.hmacKey = Buffer.from(options.hmacSecret, "utf8");
    } else {
      if (options.hmacSecret.byteLength === 0) {
        throw new JanusDshError(
          "INVALID_HMAC_SECRET",
          "HMAC secret must not be empty.",
        );
      }
      this.hmacKey = Buffer.from(options.hmacSecret);
    }

    this.nowSec = options.nowSec ?? (() => Math.floor(Date.now() / 1000));
    this.defaultTtlSeconds = validateTtlSeconds(
      options.defaultTtlSeconds ?? DEFAULT_PAIRING_TTL_SECONDS,
    );
  }

  assertNoCredentialLeak(payload: unknown): void {
    inspectForCredentialLeak(payload, new WeakSet<object>(), 0, "payload");
  }

  createPairingChallenge(req: PairingChallengeRequest): PairingChallengeResult {
    this.assertNoCredentialLeak(req);

    if (typeof req.clientId !== "string" || req.clientId.trim().length === 0) {
      throw new JanusDshError(
        "INVALID_PAIRING_CLIENT",
        "Pairing request requires a non-empty clientId.",
      );
    }

    const clientId = req.clientId.trim();
    const origin = validatePairingOrigin(req.origin);
    const scopes = validateAndNormalizeScopes(req.scopes);
    const ttlSeconds = validateTtlSeconds(req.ttlSeconds ?? this.defaultTtlSeconds);
    const issuedAtSec = this.nowSec();
    const expiresAtSec = issuedAtSec + ttlSeconds;
    const code = `jdc_${crypto.randomBytes(16).toString("hex")}`;

    this.challenges.set(code, {
      code,
      clientId,
      origin,
      scopes,
      issuedAtSec,
      expiresAtSec,
      ttlSeconds,
      used: false,
    });

    return {
      code,
      clientId,
      origin,
      scopes: [...scopes],
      expiresAtSec,
      ttlSeconds,
    };
  }

  exchangeChallenge(code: string, clientId: string): PairingExchangeResult {
    if (typeof code !== "string" || code.length === 0) {
      throw new JanusDshError(
        "INVALID_PAIRING_CODE",
        "Pairing code is missing or empty.",
      );
    }

    const challenge = this.challenges.get(code);
    if (!challenge) {
      throw new JanusDshError(
        "INVALID_PAIRING_CODE",
        "Unknown pairing challenge code.",
      );
    }

    if (challenge.used) {
      throw new JanusDshError(
        "PAIRING_CODE_USED",
        "Pairing challenge code has already been exchanged.",
      );
    }

    const now = this.nowSec();
    if (now >= challenge.expiresAtSec) {
      throw new JanusDshError(
        "PAIRING_CODE_EXPIRED",
        "Pairing challenge code has expired.",
        { expiresAtSec: challenge.expiresAtSec, nowSec: now },
      );
    }

    if (typeof clientId !== "string" || clientId.trim() !== challenge.clientId) {
      throw new JanusDshError(
        "PAIRING_CLIENT_MISMATCH",
        "Pairing challenge clientId does not match exchange caller.",
      );
    }

    challenge.used = true;

    const claims: ScopedPairingTokenClaims = {
      jti: `jti_${crypto.randomUUID()}`,
      clientId: challenge.clientId,
      origin: challenge.origin,
      scopes: [...challenge.scopes],
      issuedAtSec: now,
      expiresAtSec: now + challenge.ttlSeconds,
    };

    const payloadB64u = Buffer.from(JSON.stringify(claims), "utf8").toString("base64url");
    const sigB64u = this.signPayload(payloadB64u);
    const token = `${TOKEN_PREFIX}${payloadB64u}.${sigB64u}`;

    return {
      token,
      claims: {
        ...claims,
        scopes: [...claims.scopes],
      },
    };
  }

  verifyToken(token: string, requiredScope?: PairingScope): ScopedPairingTokenClaims {
    if (typeof token !== "string" || !token.startsWith(TOKEN_PREFIX)) {
      throw new JanusDshError(
        "INVALID_PAIRING_TOKEN",
        "Malformed pairing token prefix.",
      );
    }

    const body = token.slice(TOKEN_PREFIX.length);
    const dotIndex = body.indexOf(".");
    if (dotIndex <= 0 || dotIndex !== body.lastIndexOf(".")) {
      throw new JanusDshError(
        "INVALID_PAIRING_TOKEN",
        "Malformed pairing token structure.",
      );
    }

    const payloadB64u = body.slice(0, dotIndex);
    const actualSigB64u = body.slice(dotIndex + 1);
    if (payloadB64u.length === 0 || actualSigB64u.length === 0) {
      throw new JanusDshError(
        "INVALID_PAIRING_TOKEN",
        "Pairing token payload or signature is empty.",
      );
    }

    const expectedSigB64u = this.signPayload(payloadB64u);
    const actualBuf = Buffer.from(actualSigB64u, "utf8");
    const expectedBuf = Buffer.from(expectedSigB64u, "utf8");

    if (
      Buffer.byteLength(actualBuf) !== Buffer.byteLength(expectedBuf) ||
      !crypto.timingSafeEqual(actualBuf, expectedBuf)
    ) {
      throw new JanusDshError(
        "INVALID_PAIRING_TOKEN",
        "Pairing token signature verification failed.",
      );
    }

    let parsed: unknown;
    try {
      const decoded = Buffer.from(payloadB64u, "base64url").toString("utf8");
      parsed = JSON.parse(decoded);
    } catch {
      throw new JanusDshError(
        "INVALID_PAIRING_TOKEN",
        "Pairing token payload is not valid JSON.",
      );
    }

    const claims = this.validateClaimsShape(parsed);

    if (this.revokedJtis.has(claims.jti)) {
      throw new JanusDshError(
        "TOKEN_REVOKED",
        `Pairing token "${claims.jti}" has been revoked.`,
        { jti: claims.jti },
      );
    }

    const now = this.nowSec();
    if (now >= claims.expiresAtSec) {
      throw new JanusDshError(
        "TOKEN_EXPIRED",
        `Pairing token "${claims.jti}" expired at ${claims.expiresAtSec}.`,
        { jti: claims.jti, expiresAtSec: claims.expiresAtSec, nowSec: now },
      );
    }

    if (requiredScope !== undefined) {
      if (!claims.scopes.includes(requiredScope)) {
        throw new JanusDshError(
          "INSUFFICIENT_PAIRING_SCOPE",
          `Token lacks required scope "${requiredScope}".`,
          { requiredScope, grantedScopes: claims.scopes },
        );
      }
    }

    return {
      ...claims,
      scopes: [...claims.scopes],
    };
  }

  revokeToken(jti: string): void {
    if (typeof jti !== "string" || jti.trim().length === 0) {
      throw new JanusDshError(
        "INVALID_PAIRING_TOKEN",
        "Cannot revoke empty token identifier (jti).",
      );
    }
    this.revokedJtis.add(jti.trim());
  }

  private signPayload(payloadB64u: string): string {
    return crypto
      .createHmac("sha256", this.hmacKey)
      .update(payloadB64u, "utf8")
      .digest("base64url");
  }

  private validateClaimsShape(raw: unknown): ScopedPairingTokenClaims {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new JanusDshError(
        "INVALID_PAIRING_TOKEN",
        "Pairing token claims must be a JSON object.",
      );
    }

    const candidate = raw as Record<string, unknown>;
    if (
      typeof candidate.jti !== "string" ||
      candidate.jti.length === 0 ||
      typeof candidate.clientId !== "string" ||
      candidate.clientId.length === 0 ||
      typeof candidate.origin !== "string" ||
      typeof candidate.issuedAtSec !== "number" ||
      !Number.isFinite(candidate.issuedAtSec) ||
      typeof candidate.expiresAtSec !== "number" ||
      !Number.isFinite(candidate.expiresAtSec)
    ) {
      throw new JanusDshError(
        "INVALID_PAIRING_TOKEN",
        "Pairing token claims are missing required fields.",
      );
    }

    const ttl = candidate.expiresAtSec - candidate.issuedAtSec;
    if (ttl < MIN_PAIRING_TTL_SECONDS || ttl > MAX_PAIRING_TTL_SECONDS) {
      throw new JanusDshError(
        "INVALID_PAIRING_TOKEN",
        "Pairing token TTL claims exceed allowed bounds.",
      );
    }

    const origin = validatePairingOrigin(candidate.origin);
    const scopes = validateAndNormalizeScopes(candidate.scopes);
    this.assertNoCredentialLeak(candidate);

    return {
      jti: candidate.jti,
      clientId: candidate.clientId,
      origin,
      scopes,
      issuedAtSec: candidate.issuedAtSec,
      expiresAtSec: candidate.expiresAtSec,
    };
  }
}
