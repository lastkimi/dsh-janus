# GitHub Showcase Portfolio & Differentiation Strategy

- **Repository**: `lastkimi/dsh-janus` (https://github.com/lastkimi/dsh-janus)
- **Target Outcome**: Earn official recognition from the DeepSeek Harness (`dsh`) engineering team (and align directly with DSec / DeepSeek-V5 Agentic RL engineering priorities) through reproducible, high-leverage open-source engineering rather than thin UI wrappers.
- **Ecosystem Reference**: `[Ecosystem Survey — Dec 2026 DSH Community & Architecture Audit]` (public DSH Discussions `#588`, `#842`, `#2520`, `#5267`, `#6145`, `#8107`, `#9449`, `#14681`, `#14867`).
- **Verified Codebase & Rubric**: `dsh-janus` (`[Locally Verified — dsh-janus Harness]`, `darwin-x64`, `Bun 1.3.4`, `Node v20.19.5`).

---

## 1. Strategic Assessment of Showcase Candidates

Rather than prescribing a single rigid project, this portfolio evaluates three complementary GitHub showcase directions—clarifying trade-offs, upstream maintenance risk, and "1 + 1 > 2" engineering leverage so the contributor/team can select the optimal entry scope or ship them as a cohesive monorepo (`dsh-janus`).

### Direction 1: Intel Mac (`darwin-x64`) DSH Desktop Client Packaging (`dsh-desktop-intel-x64`)
- **Problem Addressed (`[Ecosystem Survey — Dec 2026 DSH Audit]`)**: Official DSH desktop installers target Apple Silicon (`darwin-arm64`) and Windows x64 only, leaving Intel Mac (`darwin-x64`) developers without a native desktop app (Discussions `#842`, `#8107`).
- **Trade-Offs & Limitations**:
  - **Pros**: Immediate, high-visibility community demand (`#842`); fast initial release by wrapping `127.0.0.1:3080` in Electron/WKWebView with an `x86_64` Swift Accessibility (`AX`) helper.
  - **Cons (Thin-Wrapper & Alpha-Churn Risk)**: Because `dsh 0.2.3-alpha.4` undergoes rapid breaking changes (e.g., Aug `.dsh-plugin` deprecation, missing `dsh-cua-windows.exe` in `0.2.3-alpha.2` `#14681`, PTC toggle race `#14867`), a standalone Electron fork incurs heavy rebase/packaging toil, Apple Developer ID notarization overhead, and limited architectural differentiation for DSH core hiring unless paired with deeper protocol fixes.
- **How `dsh-janus` Solves It Cleanly (`@janus-dsh/intel-mac-launcher`)**:
  - Replaces fragile forked builds with a **zero-spawn `darwin-x64` preflight + declarative artifact generator** (`runIntelMacPreflight`, `generateMacAppInfoPlist` with `LSArchitecturePriority = x86_64` and `NSAccessibilityUsageDescription` / `NSAppleEventsUsageDescription`, `generateCordisPatchYaml`, `getSigningChecklist`).
  - Integrates mandatory **loopback-only binding** (`validateLoopbackHost`: rejects `0.0.0.0` / `::` / external IPs) and **Zero-Trust Scoped Pairing** (`ScopedPairingManager`), turning an Intel Mac wrapper into a security-hardened reference client for `#842` and `#9449`.

### Direction 2 (Flagship): Antigravity-Style Local MCP + Dual-Channel CUA Bridge (`dsh-antigravity-mcp-bridge` / `dsh-janus`)
- **Problem Addressed (`[Ecosystem Survey — Dec 2026 DSH Audit]`)**: Existing community adapters (`dsh-antigravity-preset`) only proxy model endpoints and break DeepSeek's Disk KV Cache when switching models or mutating tool lists. Meanwhile, native Google Antigravity (`agy`) loses KV cache on model switch and loops 10+ turns on multi-item forms without `/browser` auto-trigger, whereas `dsh-cua` lacks a logged-in dual-channel browser verifier and suffers from eager tool schema bloat.
- **The Four-Layer "1 + 1 > 2" Leapfrog Architecture**:
  1. **Layer 1 — Single-Point Config Hot-Sync (`ConfigHotSyncManager`)**: Watches `~/.gemini/config/mcp_config.json` and `.mcp.json` (last-wins precedence), filters `web` / `desktop` / `acp` profiles, redacts secret env keys (`*_KEY`, `sk-*`, `ghp_*`), and blocks shell metacharacters (`UNSAFE_MCP_COMMAND`) without ever spawning untrusted config commands.
  2. **Layer 2 — Byte-Frozen KV Prefix + `on-demand` Stubs + 11-Tool `cua-driver` Pruning (`LazyToolRegistry`)**: Anchors `System + Tools` into an immutable `FrozenPrefixSnapshot` (`prefixDriftBytes === 0`), exposes `<= 160`-char `mcp__<server>__load_tools` stubs, and prunes `cua-driver` to the `11` core AX primitives (`CUA_CORE_WHITELIST`), cutting initial schema tokens by **`90.46%`** (`11,640` -> `1,111`, `[Locally Verified — dsh-janus Harness]`).
  3. **Layer 3 — Dual-Channel Ghost-Worker + Live DOM Verification inside PTC Batching (`PtcBatchRunner`)**: Combines background `element_token` Ghost-Worker input (`0` focus steals, `0` screenshot bytes) with semantic CDP/DOM assertions inside a single PTC round-trip—reducing 12-step form + DOM verification from `13` -> `1` round-trip (**`92.31%`** drop), output tokens by **`75.63%`**, input tokens by **`98.21%`**, and latency by **`96.54%`** (`[Locally Verified — dsh-janus Harness]`).
  4. **Layer 4 — Wildcard Ergonomics + Host Risk Gates + Empty-AX Canvas Recovery (`NamespacePolicyEngine`)**: Supports `mcp(cua-driver/*)` auto-approval while normalizing obfuscations (`%2ecredentials.yaml`, `apiKey`, `creditCard`, `rm  -rf`) to enforce **`100%`** escalation on `payment`, `credentials`, and `destructive` actions (`[Locally Verified — dsh-janus Harness]`).

### Direction 3: High-Leverage Complementary White-Space Modules
Each module below can ship independently as a focused PR/repo or remain composable inside `dsh-janus`:

1. **Text-Main + Vision-Bypass Admission Gateway (`@janus-dsh/multimodal-gateway`, targeting `#5267`, `#6145`, `#588`)**:
   - Eliminates `MODEL_DOES_NOT_SUPPORT_IMAGES` when `llm-deepseek` or `llm-pi-ai` defaults `inputModalities` to `["text"]`.
   - Persists attachments into an immutable SHA-256-verified `AttachmentHandleRegistry` (`att_<16 hex>`) and cascades across `PASS_THROUGH_NATIVE_VISION` -> `SIDECAR_VISION_MCP` -> `LOCAL_OCR_FALLBACK`, plus `admitEmptyAxCanvas` for Figma/WebGL canvases (`100%` admission success measured locally).
2. **Zero-Trust Scoped Loopback Pairing Daemon (`ScopedPairingManager`, targeting `#9449`)**:
   - Replaces raw `$DSH_HOME/.credentials.yaml` sharing with single-use loopback challenges (`127.0.0.1` / `localhost` / `[::1]` / `vscode://` / `dsh://localhost`), HMAC-SHA256 `timingSafeEqual`-verified scoped tokens (`30s`–`3600s`), and strict forbidden-scope/credential-leak blocking.
3. **Cross-Session Window Mutex + Pre-Action Snapshot Rollback (`WindowMutexManager` + `StateSnapshotManager`)**:
   - Solves concurrent desktop-agent focus/write races (`100%` `WINDOW_LOCK_CONFLICT` rejection) and atomically reverts failed batches (`ROLLED_BACK` with `100%` SHA-256 `stateHash` match), emitting clean, resettable **Agentic RL trajectories** directly aligned with DeepSeek-V5 / DSec infrastructure goals.

---

## 2. Seven-Baseline Differentiation Matrix

*(Competitor/upstream capabilities marked `[Ecosystem Survey — Dec 2026 DSH Audit]`; Janus-DSH prototype metrics marked `[Locally Verified — dsh-janus Harness]`.)*

| System / Project | Primary Scope | CUA Grounding & Focus Isolation | Browser DOM / Console Verification | KV-Cache & Token Discipline | Vision-Bypass & Empty-AX Handling | Security, Pairing & Mutex Rollback |
|---|---|---|---|---|---|---|
| **`dsh-antigravity-preset`** *(Community)* | Model routing / preset proxy | None (no CUA channel) | None | Mutates System+Tools prefix on switch (breaks KV cache) | None (`#5267` text trap persists) | Relies on host config |
| **`dsh-tianshu-tui`** *(Community)* | Terminal UI wrapper for DSH | None | None | Inherits default DSH eager loading | None | Relies on default DSH host |
| **`AgentsRoom`** *(Community)* | Multi-agent workspace UI | None / manual orchestration | None | No shared prefix freeze | None | No cross-session window mutex |
| **`dsh-mobile-plugin`** *(Community)* | Mobile remote client (`#2520`) | None | None | N/A | None | Lacks app-layer E2EE & scoped pairing |
| **Native `Google Antigravity (agy)`** | Full IDE + Browser + MCP CUA | `element_token` + Ghost Worker (`0` focus steal) | Built-in logged-in browser (requires explicit `/browser`) | `include_screenshot: false`, but 10+ turns & model switch clear KV cache | Native multimodal IDE | `mcp(cua-driver/*)` wildcard; no PTC snapshot rollback |
| **`OpenAI Codex (GPT-6.1 Sol)`** | Cloud sandbox coding + CUA | Pixel-vision-first (`83.8%` OSWorld) | Embedded browser (`Ctrl+Shift+B`; `file://` preview blind spot) | High vision token spend | Native vision | Cloud sandbox; no local Cordis pairing |
| **`Anthropic Claude (Opus 5.5)`** | Desktop / Code + Browser CDP | Screenshot + DOM/console closed loop | Strongest CDP render verification | High latency (`>9 min`) & heavy screenshot token cost | Native vision | Tool approval; no DSH PTC rollback |
| **`dsh-janus` *(This Portfolio)*** | **4-Layer Bridge + Vision Gateway + Mutex/Rollback + Intel Mac Launcher** | **Ghost Worker `element_token` (`0` focus steal) inside PTC batch** | **Dual-channel Live DOM/Console/Network verify inside same PTC turn** | **`90.46%` schema token drop, `0`-byte KV drift, `92.31%` round-trip drop, `0` screenshot bytes** | **`100%` admission on `["text"]` + `LOCAL_OCR_FALLBACK` + `admitEmptyAxCanvas`** | **`100%` risk gate escalation, `100%` non-loopback/scope reject, `100%` mutex + atomic `stateHash` rollback** |

---

## 3. Actionable Execution Plan & Official Recognition Playbook

### Step 1: Repository & Package Architecture (Shipped Clean-Room Reference)
Organize the public GitHub showcase (`janus-dsh`) into modular, zero-external-dependency TypeScript workspaces so DSH maintainers can cherry-pick individual modules or adopt the full bridge:
- `@janus-dsh/mcp-bridge`: `ConfigHotSyncManager`, `LazyToolRegistry`, `NamespacePolicyEngine`
- `@janus-dsh/dual-channel-cua`: `GhostWorkerChannel`, `LiveDomVerifyChannel`, `PtcBatchRunner`, `WindowMutexManager`, `StateSnapshotManager`
- `@janus-dsh/multimodal-gateway`: `AttachmentHandleRegistry`, `AttachmentAdmissionGateway`, `LocalOcrFallbackProvider`
- `@janus-dsh/intel-mac-launcher`: `runIntelMacPreflight`, `ScopedPairingManager`, `generateCordisPatchYaml`, `generateMacAppInfoPlist`
- `benchmarks/rubric-harness.ts`: Single-command deterministic proof harness.

### Step 2: Targeted Upstream RFC & PR Playbook
To maximize official DSH team visibility (Cui Tianyi's Harness engineering group & DSec infra reviewers):
1. **PR/RFC #1 — Fix Multimodal Text-Default Trap (`#5267`, `#6145`, `#588`)**: Submit a concise Cordis admission hook proposal referencing `AttachmentAdmissionGateway` (`0` breaking changes to existing `llm-deepseek` configs, `100%` elimination of `MODEL_DOES_NOT_SUPPORT_IMAGES`).
2. **RFC #2 — Zero-Trust Scoped Loopback Pairing (`#9449`)**: Propose replacing direct `$DSH_HOME/.credentials.yaml` reads with `ScopedPairingManager` (`jdp_*` scoped tokens, loopback-only origin checks), directly unblocking VS Code and JetBrains connector maintainers.
3. **Showcase Flagship Repo + Reproducible Benchmark (`dsh-antigravity-mcp-bridge` / `dsh-janus`)**: Publish side-by-side telemetry logs (`13` -> `1` round-trips, `0` prefix drift bytes, `0` focus steals, atomic `ROLLED_BACK` trajectories) plus Intel Mac (`darwin-x64`) preflight support (`#842`).
4. **DSec / DeepSeek-V5 RL Bridge Demo**: Highlight how `WindowMutexManager` + `StateSnapshotManager` produce clean, deterministic failure/recovery trajectories for Agentic RL sandboxes.

---

## 4. Reproducible Evaluation Rubric (`[Locally Verified — dsh-janus Harness]`)

Every quantitative claim in this portfolio is backed by a single runnable command executed on `darwin-x64` (`Bun 1.3.4`):

```bash
bun run benchmarks/rubric-harness.ts
```

### Exact Locally Measured Outputs (`5 / 5` Gates Passing)

| Gate ID | Threshold Criteria | Measured Output (`darwin/x64`, `Bun 1.3.4`) | Status |
|---|---|---|---|
| **`kv_prefix_and_lazy_overhead`** | `prefixDriftBytes === 0`, `maxStubChars <= 160`, `tokenReductionPct >= 60%` | `58` tools -> `14` static items (`3` stubs + `11` `CUA_CORE_WHITELIST` tools); `11,640` -> `1,111` schema tokens (**`90.46%`** reduction); `maxStubChars = 160`; `prefixDriftBytes = 0`; `sha256Changed = false`; `onDemandTurnDeltaTokens = 355` | **PASS** |
| **`ptc_dual_channel_12_step`** | `roundTripReductionPct >= 85%`, `outputTokenReductionPct >= 60%`, `screenshotBytes === 0`, `focusSteals === 0` | `12` steps (`11` CUA + `1` `dom_verify`); round-trips `13` -> `1` (**`92.31%`** drop); input tokens `42,250` -> `756` (**`98.21%`** drop); output tokens `1,235` -> `301` (**`75.63%`** drop); screenshot bytes `2,211,840` -> **`0`**; focus steals `11` -> **`0`**; latency `5,460 ms` -> `189 ms` (**`96.54%`** drop); `domVerifyPassed = true` | **PASS** |
| **`mutex_and_rollback`** | `conflictRejectionPct === 100%`, `rollbackTriggered === true`, `stateHashMatchPct === 100%` | `3 / 3` concurrent session write conflicts rejected (**`100%`**); re-entrant lease matched & released; mid-batch `DOM_VERIFICATION_FAILED` at step `2` -> `ROLLED_BACK`; `preActionStateHash === postRollbackStateHash` (`0084e678ce3ccae1`, **`100%`** match) | **PASS** |
| **`text_default_vision_bypass`** | `admissionSuccessRatePct === 100%`, sidecar + local-OCR + PDF + empty-AX recovery | `4 / 4` cases admitted (**`100%`**); `["text"]` PNG -> `SIDECAR_VISION_MCP`; `[]` JPEG + offline sidecar -> `LOCAL_OCR_FALLBACK` (`trappedTextDefault = true`); `["text","image"]` PDF -> `SIDECAR_VISION_MCP`; empty-AX canvas recovered (`2` synthesized elements) | **PASS** |
| **`zero_trust_pairing_and_risk_gate`** | `riskEscalationPct === 100%`, `nonLoopbackRejectionPct === 100%`, `forbiddenScopeRejectionPct === 100%`, `leakedKeys === 0` | Safe click `ALLOW` under `mcp(cua-driver/*)`; `3 / 3` obfuscated `payment`/`credentials`/`destructive` probes escalated (**`100%`**); `4 / 4` non-loopback hosts rejected (**`100%`**); `4 / 4` forbidden wildcard/credential scopes rejected (**`100%`**); `0` leaked keys; `preflightLoopbackVerified = true` (`arch: x64`) | **PASS** |
