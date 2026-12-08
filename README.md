# dsh-janus

English | [中文](README.zh.md)

[![CI](https://github.com/lastkimi/dsh-janus/actions/workflows/ci.yml/badge.svg)](https://github.com/lastkimi/dsh-janus/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Zero External Dependencies](https://img.shields.io/badge/dependencies-0-brightgreen.svg)](scripts/typecheck-bundle.ts)

**Zero-drift MCP KV-Cache shield, Dual-Channel Chrome CDP Computer Use (1-turn PTC + `0` focus steals), Vision-Bypass gateway, and atomic Agentic-RL rollback plugin for [DeepSeek Harness (`dsh`)](https://github.com/deepseek-ai/deepseek-harness).**

---

## Why `dsh-janus`?

DeepSeek Harness (`dsh`) ships a powerful Cordis micro-kernel and persistent **PTC (`run_code`)** loop, yet everyday workflows hit three structural bottlenecks:

1. **MCP Schema Bloat & KV-Cache Thrashing**: Mounting multiple MCP servers eagerly injects 10,000+ tool tokens and breaks DeepSeek Disk KV Cache whenever tool lists mutate mid-session.
2. **Multimodal "Text-Default Trap" (`#5267`, `#6145`, `#588`)**: `llm-deepseek` and `llm-pi-ai` default `inputModalities` to `["text"]`, causing screenshots, PDFs, and `<canvas>` UIs to fail with `MODEL_DOES_NOT_SUPPORT_IMAGES`.
3. **Browser / CUA Round-Trip & Focus Tax**: Traditional CUA loops burn dozens of turns and megabytes of screenshots while stealing window focus, whereas `dsh` lacks an integrated dual-channel Chrome CDP verifier with atomic failure rollback.

`dsh-janus` combines **Antigravity-style background dual-channel execution** with **DSH single-turn PTC batching**, **zero external npm dependencies**, and **deterministic SHA-256 state rollback** so every failed browser/GUI trajectory resets cleanly for **DeepSeek-V5 / DSec Agentic RL**.

---

## Four-Layer Architecture

```text
+-----------------------------------------------------------------------------+
| Layer 1: Config Hot-Sync & Secret Redaction        (@janus-dsh/mcp-bridge)  |
|  - Merges mcp_config.json + .mcp.json (last-wins, zero-spawn validation)    |
|  - Redacts *_KEY / sk-* / ghp_* secrets; blocks shell metacharacters        |
+-----------------------------------------------------------------------------+
| Layer 2: Byte-Frozen KV Prefix & Lazy Stubs        (@janus-dsh/mcp-bridge)  |
|  - <= 160-char mcp__<server>__load_tools stubs + 11 CUA core primitives     |
|  - Immutable FrozenPrefixSnapshot -> 0-byte KV prefix drift across turns    |
+-----------------------------------------------------------------------------+
| Layer 3: Dual-Channel Chrome CDP + Mutex Rollback  (dual-channel + cdp)     |
|  - Background element_token Ghost-Worker + live CDP DOM/Console/Net checks  |
|  - 1-turn PTC batching (0 focus steals, 0 screenshot bytes)                 |
|  - WindowMutexManager + remote/local SHA-256 atomic rollback on failure     |
+-----------------------------------------------------------------------------+
| Layer 4: Vision-Bypass & Zero-Trust Pairing        (multimodal + launcher)  |
|  - Native -> Sidecar Vision MCP -> Local OCR cascade + empty-AX canvas fix  |
|  - Normalized risk gates (payment/credentials/destructive) + loopback jdp_*  |
+-----------------------------------------------------------------------------+
```

---

## Seven-Baseline Differentiation

*(Competitor/upstream capabilities come from the [Optimization Roadmap](docs/DSH_OPTIMIZATION_ROADMAP.md); `dsh-janus` measurements are verified locally via `bun run benchmarks/rubric-harness.ts`.)*

| System / Project | CUA Grounding & Focus Isolation | Browser DOM / Console Verification | KV-Cache & Token Discipline | Vision-Bypass & Empty-AX | Security, Pairing & Rollback |
|---|---|---|---|---|---|
| **`dsh-antigravity-preset`** | None | None | Mutates prefix on switch (breaks KV cache) | None | Relies on host config |
| **`dsh-tianshu-tui`** | None | None | Default eager loading | None | Relies on host config |
| **`AgentsRoom`** | Manual multi-agent UI | None | No shared prefix freeze | None | No cross-session window mutex |
| **`dsh-mobile-plugin`** | None | None | N/A | None | Lacks scoped pairing |
| **Google Antigravity (`agy`)** | `element_token` Ghost Worker (`0` focus steal) | Built-in logged-in browser | `include_screenshot: false`, multi-turn loops | Native multimodal IDE | Wildcard rules; no PTC rollback |
| **OpenAI Codex (`GPT-6.1 Sol`)** | Pixel-vision-first | Embedded browser (`file://` blind spot) | High vision token spend | Native vision | Cloud sandbox; no Cordis pairing |
| **Claude (`Opus 5.5`)** | Screenshot + DOM/console loop | CDP DOM/console loop | Heavy latency & screenshot cost | Native vision | Tool approval; no DSH rollback |
| **`dsh-janus` *(This Repo)*** | **Ghost Worker `element_token` over live Chrome CDP inside 1 PTC turn (`0` focus steals)** | **Live CDP `Runtime` / `Network` / selector assertions inside same turn** | **`90.46%` schema drop, `0`-byte KV drift, `92.31%` round-trip drop, `0` screenshot bytes** | **`100%` admission on `["text"]` + `LOCAL_OCR_FALLBACK` + canvas recovery** | **`100%` obfuscated risk gate, `100%` loopback pairing, `100%` mutex + atomic `stateHash` rollback** |

---

## Locally Verified Benchmark Rubric (`5 / 5` Gates PASS)

Run the single-command deterministic benchmark suite on `Bun` or built `Node.js`:

```bash
bun run rubric
# or after building lib/:
node lib/cli.js rubric --json
```

| Gate ID | Threshold | Locally Measured Result (`darwin/x64`, `Bun 1.3.4`) | Status |
|---|---|---|---|
| **`kv_prefix_and_lazy_overhead`** | `prefixDriftBytes === 0`, stub `<= 160`, reduction `>= 60%` | `58` tools -> `14` static items (`3` stubs + `11` core tools); `11,640` -> `1,111` tokens (**`90.46%`** drop); max stub `160` chars; `0` drift bytes | **PASS** |
| **`ptc_dual_channel_12_step`** | round-trips `-85%+`, output tokens `-60%+`, `0` screenshots, `0` focus steals | `12` steps (`11` CUA + `1` `dom_verify`); `13` -> `1` round-trip (**`92.31%`** drop); input `42,250` -> `756` (**`98.21%`** drop); output `1,235` -> `301` (**`75.63%`** drop); `0` screenshot bytes; `0` focus steals; `5,460 ms` -> `189 ms` (**`96.54%`** drop) | **PASS** |
| **`mutex_and_rollback`** | `100%` conflict reject, `ROLLED_BACK`, `100%` `stateHash` match | `3 / 3` concurrent session conflicts rejected (**`100%`**); mid-batch `DOM_VERIFICATION_FAILED` -> `ROLLED_BACK` matching exact pre-action `stateHash` (`0084e678ce3ccae1`) | **PASS** |
| **`text_default_vision_bypass`** | `100%` admission, sidecar + OCR + PDF + empty-AX recovery | `4 / 4` cases admitted (**`100%`**): `["text"]` PNG -> `SIDECAR_VISION_MCP`, `[]` JPEG + offline sidecar -> `LOCAL_OCR_FALLBACK`, PDF -> `SIDECAR_VISION_MCP`, empty-AX canvas -> `2` synthesized elements | **PASS** |
| **`zero_trust_pairing_and_risk_gate`** | `100%` risk escalation, `100%` non-loopback/scope reject, `0` leaks | `3 / 3` obfuscated `payment`/`credentials`/`destructive` probes escalated under `mcp(cua-driver/*)`; `4 / 4` non-loopback hosts & `4 / 4` forbidden scopes rejected; `0` leaked keys | **PASS** |

---

## Quickstart

### 1. Run Tests, Bundle Audit & Node.js Build

```bash
git clone https://github.com/lastkimi/dsh-janus.git
cd dsh-janus

# Unit, CDP WebSocket, Cordis plugin, adversarial security & acceptance tests
bun test

# Zero-external-dependency AST import audit & Bun.build check
bun run typecheck-bundle

# Build Node.js ESM plugin & CLI into lib/
bun run build
node lib/cli.js doctor --json
node lib/cli.js rubric --json
```

### 2. Mount into DeepSeek Harness (`dsh`) + Local Chrome CDP

1. Launch Chrome/Chromium with loopback remote debugging enabled:
   ```bash
   "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
     --remote-debugging-port=9222 \
     --remote-debugging-address=127.0.0.1
   ```
2. Generate and paste the `cordis.patch.yml` entry into `~/.dsh/profiles/web/cordis.patch.yml`:
   ```bash
   node lib/cli.js print-patch --cdp-port 9222
   ```
   ```yaml
   - insert:
       - id: janus
         name: 'dsh-janus'
         config:
           cdpHost: '127.0.0.1'
           cdpPort: 9222
           deliveryMode: 'background'
           maxStubChars: 160
           enableVisionBypass: true
           enableRiskGate: true
   ```

---

## Workspace Packages

| Package | Purpose |
|---|---|
| `packages/shared-types` | Canonical types, `CUA_CORE_WHITELIST` (`11` tools), `MAX_LAZY_STUB_CHARS` (`160`), `JanusDshError` |
| `packages/mcp-bridge` | `ConfigHotSyncManager`, `LazyToolRegistry` (frozen KV prefix), `NamespacePolicyEngine` (normalized risk gates) |
| `packages/dual-channel-cua` | `GhostWorkerChannel`, `LiveDomVerifyChannel`, `PtcBatchRunner`, `WindowMutexManager`, `StateSnapshotManager` |
| `packages/cdp-driver` | Loopback-guarded `discoverCdpTargets`, `CdpRpcSession` (WebSocket JSON-RPC + live diagnostics), `CdpDualChannelBridge` |
| `packages/multimodal-gateway` | `AttachmentHandleRegistry` (SHA-256 verified), `AttachmentAdmissionGateway`, `LocalOcrFallbackProvider` |
| `packages/intel-mac-launcher` | Zero-spawn `darwin-x64` preflight, `ScopedPairingManager` (`jdp_*`), `cordis.patch.yml` & `Info.plist` generators |
| `packages/dsh-plugin` | Cordis plugin (`name = "janus"`, `inject = ["tools"]`, `apply()`), 4 DSH tools + Node/Bun `dsh-janus` CLI |

---

## Strategy Docs, Upstream RFCs & Roadmap

- **Optimization Roadmap**: [docs/DSH_OPTIMIZATION_ROADMAP.md](docs/DSH_OPTIMIZATION_ROADMAP.md)
- **Portfolio & Differentiation Matrix**: [docs/GITHUB_SHOWCASE_PORTFOLIO.md](docs/GITHUB_SHOWCASE_PORTFOLIO.md)
- **Upstream `deepseek-ai/deepseek-harness` RFC Drafts**: [docs/UPSTREAM_RFC_PLAYBOOK.md](docs/UPSTREAM_RFC_PLAYBOOK.md)

### Evolution Plan (`v0.1` -> `v1.0`)
- **`v0.1` (Shipped)**: Zero-dependency MCP KV-Cache Shield, Vision-Bypass Gateway, Loopback Chrome CDP Dual-Channel PTC Bridge, Cordis Plugin & Node/Bun CLI.
- **`v0.2`**: Live DSH `cordis.yml` profile auto-installer + multi-tab CDP target router + `dsh-janus doctor --fix`.
- **`v0.3`**: Prefix-preserving cross-subscription quota failover router + native macOS `x86_64` / Linux `AT-SPI2` optional sidecar adapters.
- **`v1.0`**: DSec / DeepSeek-V5 deterministic Agentic-RL trajectory bundle exporter (`(preSnapshotHash, ptcBatch, domVerification, rollbackStatus)`).

## License

MIT © 2026 [lastkimi](https://github.com/lastkimi)
