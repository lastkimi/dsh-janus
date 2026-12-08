# Upstream `deepseek-ai/deepseek-harness` RFC Playbook

Two minimal, zero-breaking-change RFC drafts extracted from `dsh-janus` (https://github.com/lastkimi/dsh-janus) for direct submission to `deepseek-ai/deepseek-harness`.

---

## RFC-01: Host-Level Multimodal Vision-Bypass Admission Seam (`#5267`, `#6145`, `#588`)

### Problem
In `dsh` (`llm-deepseek` / `llm-pi-ai`), custom model entries default `inputModalities` to `["text"]` (or `[]` when omitted). Host attachment admission rejects screenshots, PDFs, and empty-AX canvas captures with `MODEL_DOES_NOT_SUPPORT_IMAGES` before any registered OCR or vision sidecar plugin can inspect the payload.

### Proposed Capability Seam
1. Separate **immutable attachment persistence** (`ctx.attachments.saveImages` / SHA-256 content-addressed `att_<hex>` handle) from **model modality capability**.
2. Add a three-tier resolution cascade at request assembly:
   - `PASS_THROUGH_NATIVE_VISION`: if `model.inputModalities` includes the required modality (`image` or `pdf`).
   - `SIDECAR_VISION_MCP`: if a healthy vision/PDF MCP sidecar is mounted, synthesize structured text + UI bounding tokens.
   - `LOCAL_OCR_FALLBACK`: deterministic offline fallback when sidecars are unavailable, injecting a structured `[VISION_BYPASS_ATTACHMENT handle=att_...]` text block into the user turn.
3. Support `source: "empty_ax_canvas"` so CUA sessions encountering WebGL/Figma/custom `<canvas>` views automatically synthesize candidate `element_token` nodes without breaking the turn.

### Reference Implementation & Verification
- `packages/multimodal-gateway/src/handle-registry.ts` (`AttachmentHandleRegistry`)
- `packages/multimodal-gateway/src/vision-bypass.ts` (`AttachmentAdmissionGateway`, `LocalOcrFallbackProvider`)
- Verified `100%` admission success across `["text"]`, empty `[]` + offline sidecar, `application/pdf`, and empty-AX canvas cases in `bun run benchmarks/rubric-harness.ts`.

---

## RFC-02: Loopback-Scoped Ephemeral Client Pairing Seam (`#9449`)

### Problem
External IDE and desktop connectors (VS Code, JetBrains ACP, custom wrappers) currently read `` `$DSH_HOME/.credentials.yaml` `` directly to obtain session credentials, exposing raw upstream model API keys (`DEEPSEEK_API_KEY`) to third-party extensions.

### Proposed Capability Seam
1. Bind pairing challenge/exchange endpoints strictly to loopback origins (`127.0.0.1`, `localhost`, `[::1]`, `vscode://`, `dsh://localhost`). Reject `0.0.0.0`, `::`, and external origins at admission.
2. Issue single-use pairing codes (`30s`–`3600s` TTL) exchanged for HMAC-SHA256 `timingSafeEqual`-verified scoped tokens (`jdp_<payload>.<sig>`).
3. Restrict token scopes to least-privilege capabilities (`cua:read`, `cua:execute`, `mcp:status`, `mcp:invoke`, `session:read`, `vision:attach`) and unconditionally reject `*`, `credentials:*`, `secrets:*`, and `admin:*`.

### Reference Implementation & Verification
- `packages/intel-mac-launcher/src/preflight.ts` (`validateLoopbackHost`, `probeLoopbackPort`)
- `packages/intel-mac-launcher/src/scoped-pairing.ts` (`ScopedPairingManager`)
- Verified `100%` non-loopback rejection, `100%` forbidden-scope rejection, and `0` leaked secret keys in `bun run benchmarks/rubric-harness.ts`.
