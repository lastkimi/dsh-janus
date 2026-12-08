# DeepSeek Harness (DSH) Optimization & Prioritized Roadmap

- **Subject**: DeepSeek Harness (`dsh`, `0.2.3-alpha.4`, MIT-licensed, Cordis micro-kernel)
- **Primary Reference**: `[Ecosystem Survey — Dec 2026 DSH Community & Architecture Audit]` (referencing public DSH Discussions `#588`, `#842`, `#2520`, `#5267`, `#6145`, `#8107`, `#9449`, `#14681`, `#14867`)
- **Repository Companion**: `dsh-janus` (https://github.com/lastkimi/dsh-janus) zero-dependency monorepo (`packages/*`, `benchmarks/rubric-harness.ts`)

---

## 1. Access Audit & Epistemic Provenance

Every claim in this roadmap is explicitly partitioned by verification tier:

| Claim Category | Provenance Tag | Scope & Access Audit |
|---|---|---|
| **Upstream DSH Ecosystem, Discussions, Benchmarks & Hiring Signals** | `[Ecosystem Survey — Dec 2026 DSH Audit]` | Synthesized from public `deepseek-ai/deepseek-harness` repository structure and community ecosystem reports (`#588`, `#842`, `#2520`, `#5267`, `#6145`, `#8107`, `#9449`, `#14681`, `#14867`) on **2026-12-08**. Upstream community counts (~292k GitHub stars, >35k `dsh-plugin` repos, ~600 curated plugins in `awesome-dsh-plugin`, `298/582` unpublished npm package names, `83.8%` OSWorld GPT-6.1 Sol score, >9 min Claude Opus 5.5 latency, and Mar–Dec 2026 DSec/V5 engineering signals) reflect external survey inputs rather than local benchmark measurements. |
| **Host Environment & `dsh-janus` Harness Metrics** | `[Locally Verified — dsh-janus Harness]` | Verified locally on `darwin-x64` (`macOS 26.7.3`, `Bun 1.3.4`, `Node v20.19.5`, `swiftc 6.3.2`) via `bun test`, `bun run benchmarks/rubric-harness.ts`, `bun run scripts/typecheck-bundle.ts`, and `node lib/cli.js rubric --json` with zero external npm dependencies and read-only host isolation. |

---

## 2. Diagnosis & Remediation of the Five Structural Ecosystem Gaps

### Gap 1: Plugin Distribution & Security Sandbox Vacuum
- **Root Cause (`[Ecosystem Survey — Dec 2026 DSH Audit]`)**: Although DeepSeek announced a first-party plugin marketplace on Nov 5, 2026, it remains unshipped. Users install third-party plugins from community JSON registries (`awesome-dsh-plugin`), where an Aug 2026 community audit identified `298 / 582` indexed npm package names as unpublished (creating dependency/name-squatting risk). Worse, third-party Cordis plugins execute unsandboxed inside the host Node.js process with full filesystem/environment privileges, and popular plugins expose unauthenticated local HTTP routes susceptible to cross-site browser invocation.
- **Architectural Remediation**:
  1. **Capability-Scoped Worker/Isolate Boundary**: Run third-party Cordis plugins inside V8 Isolates or restricted worker threads with explicit capability manifests (`fs:read`, `net:loopback`, `cua:execute`) instead of sharing the host Node.js global environment.
  2. **Namespace Wildcard + Host Risk Gate Enforcement**: Decouple UX ergonomics (`mcp(cua-driver/*)` auto-approval) from high-risk actions via host-level argument/element normalization.
  3. **Sanitized Config & Command Validation**: Reject shell metacharacters in `stdio` commands (`;`, `|`, `&`, `` ` ``, `$(`, redirects) and redact secret environment variables (`*_KEY`, `*_TOKEN`, `sk-*`, `ghp_*`) prior to logging or snapshot persistence.
- **Janus-DSH Verification (`[Locally Verified — dsh-janus Harness]`)**: Implemented in `@janus-dsh/mcp-bridge` (`ConfigHotSyncManager` + `NamespacePolicyEngine`). Scenario 5 (`zero_trust_pairing_and_risk_gate`) demonstrates `100%` escalation across obfuscated `payment` (`creditCard` / `Pay Now`), `credentials` (`%2ecredentials.yaml` / `apiKey` / `password`), and `destructive` (`rm  -rf` / `Delete Account`) probes even under `mcp(cua-driver/*)` wildcard `ALLOW`, with `0` leaked keys.

### Gap 2: TUI & Cross-Platform Desktop Native Entry Gaps
- **Root Cause (`[Ecosystem Survey — Dec 2026 DSH Audit]`)**: Official `dsh` entrypoints consist of the Web UI (`127.0.0.1:3080`), single-shot `headless` mode, JSON-RPC `sdk`, and `acp` server mode. Official desktop installers target only Apple Silicon (`darwin-arm64`) and Windows x64, leaving **no official interactive TUI, no Linux desktop app, and no Intel Mac (`darwin-x64`) native client** (Discussions `#842`, `#8107`).
- **Architectural Remediation**:
  1. **Zero-Spawn Architecture Preflight + Loopback Launcher (`darwin-x64`)**: Provide a native `x86_64` launcher/wrapper around `127.0.0.1:3080` that verifies non-Rosetta `x64` execution, loopback availability, `swiftc` `x86_64` Accessibility helper readiness, and explicit `Info.plist` `LSArchitecturePriority = x86_64` + `NSAccessibilityUsageDescription` / `NSAppleEventsUsageDescription` entitlements.
  2. **Linux `AT-SPI2` & TUI Parity**: Pair community TUI efforts (`dsh-tianshu-tui`) and Antigravity-style `AT-SPI2` accessibility bridges so headless/SSH and Linux workstation workflows achieve full CUA parity.
- **Janus-DSH Verification (`[Locally Verified — dsh-janus Harness]`)**: Implemented in `@janus-dsh/intel-mac-launcher` (`runIntelMacPreflight`, `generateCordisPatchYaml`, `generateMacAppInfoPlist`, `getSigningChecklist`). Verified natively on this `darwin-x64` host (`platform: "darwin"`, `arch: "x64"`, `loopbackVerified: true`).

### Gap 3: Missing Zero-Trust Local Client Pairing Protocol
- **Root Cause (`[Ecosystem Survey — Dec 2026 DSH Audit]`)**: As highlighted by VS Code connector builders in Discussion `#9449`, DSH lacks a least-privilege local client pairing flow. External IDE connectors must directly read `$DSH_HOME/.credentials.yaml`—which also stores raw upstream model API keys—to reuse self-signed cookies.
- **Architectural Remediation**:
  1. **Loopback-Only Challenge/Exchange Daemon**: Issue short-lived (`30s`–`3600s`), single-use pairing codes bound strictly to loopback HTTP origins (`127.0.0.1`, `localhost`, `[::1]`) or local IDE schemes (`vscode://`, `dsh://localhost`).
  2. **Least-Privilege Scoped HMAC Tokens**: Mint signed tokens (`jdp_<payload>.<sig>`) restricted to explicit scopes (`cua:read`, `cua:execute`, `mcp:status`, `mcp:invoke`, `session:read`, `vision:attach`) while unconditionally rejecting wildcard or credential scopes (`*`, `credentials:*`, `secrets:*`, `admin:*`) and preventing `.credentials.yaml` / `sk-` / `DEEPSEEK_API_KEY` exposure.
- **Janus-DSH Verification (`[Locally Verified — dsh-janus Harness]`)**: Implemented in `ScopedPairingManager` + `validateLoopbackHost`. Scenario 5 confirms `100%` rejection of non-loopback binds (`0.0.0.0`, `::`, `192.168.1.42`, `evil.example.com`), `100%` rejection of forbidden scopes, `timingSafeEqual` signature validation, revocation, and `0` leaked credentials.

### Gap 4: Multimodal Config "Text-Default Trap"
- **Root Cause (`[Ecosystem Survey — Dec 2026 DSH Audit]`)**: In DSH's `llm-deepseek` and `llm-pi-ai` adapters, Web settings hide modality toggles and custom model overrides default to `inputModalities: ["text"]`. Consequently, host admission rejects screenshots, user images, and PDFs with `MODEL_DOES_NOT_SUPPORT_IMAGES` even when vision sidecars or OCR tools are available (Discussions `#5267`, `#6145`).
- **Architectural Remediation**:
  1. **Host-Level Admission Interceptor (`AttachmentAdmissionGateway`)**: Admit attachments unconditionally (subject to size/MIME validation) into an immutable SHA-256-verified handle registry (`att_<16 hex>`), decoupling attachment persistence from the reasoning model's declared modalities.
  2. **Three-Tier Modality Cascade**: Route to `PASS_THROUGH_NATIVE_VISION` only when the model explicitly supports the exact required MIME modality (`image` vs `pdf`); otherwise route transparently to `SIDECAR_VISION_MCP` or `LOCAL_OCR_FALLBACK`, injecting a structured text synthesis block into the prompt.
- **Janus-DSH Verification (`[Locally Verified — dsh-janus Harness]`)**: Implemented in `@janus-dsh/multimodal-gateway`. Scenario 4 confirms `100%` admission success across `llm-deepseek` (`["text"]`), trapped empty `inputModalities: []` under `llm-pi-ai` with offline sidecar fallback (`LOCAL_OCR_FALLBACK`), `application/pdf` routing (`SIDECAR_VISION_MCP`), and empty-AX canvas recovery (`admitEmptyAxCanvas` injecting `2` synthesized element tokens).

### Gap 5: High-Frequency Breaking Changes & Engineering Rough Edges
- **Root Cause (`[Ecosystem Survey — Dec 2026 DSH Audit]`)**: Rapid `0.2.x` alpha churn (e.g., Aug deprecation of `.dsh-plugin` manifest format), non-HMR plugin reload penalties requiring full daemon restarts, packaging regressions (Windows `0.2.3-alpha.2` omitting `dsh-cua-windows.exe` in `#14681`), and UI state races (PTC toggle rolling back within 2–10s when Coding Tools is off in `#14867`) degrade developer trust.
- **Architectural Remediation**:
  1. **Cordis HMR Config Bridge + Startup Preflight Gates**: Watch `~/.gemini/config/mcp_config.json` and project `.mcp.json` with deterministic diff auditing (`added | updated | removed | unchanged`) and run non-destructive preflight checks before launching desktop wrappers so missing binaries or port collisions fail fast with actionable diagnostics.
  2. **Dependency-Aware Feature Flag Validation**: Enforce capability preconditions (e.g., Coding Tools active before PTC enablement) at the host schema layer rather than optimistic client-side toggles that silently revert.

---

## 3. Evaluation of Six Official Unbuilt + Community White-Space Opportunities

| # | White-Space Opportunity (`[Ecosystem Survey — Dec 2026 DSH Audit]`) | Core Pain Point Solved | DSH Ecosystem Readiness | Prototype Status in `dsh-janus` |
|---|---|---|---|---|
| **1** | **Host-Level "Text-Main + Vision-Bypass" Gateway (`#588`)** | Eliminates `MODEL_DOES_NOT_SUPPORT_IMAGES` on `deepseek-reasoner` / custom overrides; bridges empty-AX canvases (Figma, WebGL). | High — works immediately as a Cordis admission hook without waiting for upstream model changes. | **Prototyped & Verified** (`@janus-dsh/multimodal-gateway`, `100%` admission in Scenario 4). |
| **2** | **Capability Plugin Sandbox & Local OAuth Pairing Daemon (`#9449`)** | Closes unsandboxed Node host privilege escalation and stops IDE plugins from reading `$DSH_HOME/.credentials.yaml`. | High — directly unblocks VS Code/JetBrains connector ecosystem safely. | **Pairing Prototyped & Verified** (`@janus-dsh/intel-mac-launcher`, `100%` non-loopback/scope rejection). |
| **3** | **Linux `AT-SPI2` CUA Driver + Cross-Session Window Mutex + Undo/Rollback** | Fixes `unknown tool` on Linux/WSL; prevents concurrent agent sessions from clobbering focus/state; enables clean RL trajectories. | Medium-High — Mutex & Snapshot Rollback layer is OS-agnostic; `AT-SPI2` adapter targets Linux desktop/DSec containers. | **Mutex & Rollback Verified** (`@janus-dsh/dual-channel-cua`, `100%` conflict reject & `100%` hash restore). |
| **4** | **Prefix KV-Cache-Preserving Cross-Subscription Quota Router** | Existing routers (`dsh-moa-native`, `dsh-antigravity-preset`) mutate System+Tools prefixes on route switches, triggering Cold Prefill billing. | Medium-High — requires frozen `System+Tools` prefix anchor + turn-delta hydration. | **Prefix Anchor Verified** (`LazyToolRegistry`, `0` drift bytes, `90.46%` schema token drop). |
| **5** | **Native JetBrains ACP Deep Plugin (`#8107`)** | Brings inline diff review & ACP session streaming to IntelliJ/GoLand/CLion/PyCharm. | Medium — depends on ACP protocol stability & scoped pairing token flow (#2). | Design & pairing contract ready (`vscode://` / loopback pairing extensible to JetBrains). |
| **6** | **E2EE Multi-Device Session Roaming (`#2520`)** | Existing `dsh-mobile-plugin` lacks app-layer E2EE and multi-host incremental state sync. | Lower immediate ROI vs desktop/CUA bottlenecks; high complexity across NAT traversal & conflict resolution. | Deferred to P2 roadmap. |

---

## 4. Four-Way Computer Use Architecture Comparison & "1 + 1 > 2" Leapfrog

### 4.1 Cross-Client Comparison (`[Ecosystem Survey — Dec 2026 DSH Audit]`)

| Dimension | DeepSeek Harness (`dsh-cua`) | Google Antigravity (`agy`) | OpenAI Codex (`GPT-6.1 Sol`) | Anthropic Claude (`Opus 5.5`) |
|---|---|---|---|---|
| **Primary Grounding** | Stateful Node REPL + PTC (`run_code`) over `CuaApp`/`CuaWindow` AX/UIA trees + `0–999` relative coords | Tree-first `element_token` via global MCP `cua-driver` (`include_screenshot: false`) | Pixel-vision-first (`83.8%` OSWorld screenshot-only vs `82.7%` with AX tree per Greptile Nov 2026) | Screenshot + live DOM/console loop |
| **Focus & Input Isolation** | Process-targeted input (`useSystemInput` opt-in); single active driver per instance | **Ghost Worker** background `PostMessage` delivery (`0` mouse/focus steal) | Cloud sandbox isolation | Built-in Browser panel + Chrome/Edge CDP |
| **Browser Auth & Verification** | No built-in logged-in browser | Built-in browser subagent inheriting login state (requires explicit `/browser` trigger) | Embedded browser (`Ctrl+Shift+B`), but `file://` preview blind spot causes syntax-only misses | Strongest closed-loop render/DOM/console verification |
| **Token & Latency Economics** | High batch potential via PTC `run_code`, weakened by eager tool schemas & text-default trap | Low per-step tokens (`include_screenshot: false`), but 10+ turn loops & model switches break KV cache | High vision token throughput | High latency (`>9 min` on end-to-end UI polish per XDA/WindowsForum Nov 2026) & heavy screenshot tokens |
| **OS Coverage** | macOS (`arm64`) + Windows (`x64`); lacks Linux `AT-SPI2` & Intel Mac | macOS + Windows + Linux (`AT-SPI2`) | Cloud Linux + desktop | macOS + Windows + browser CDP |

### 4.2 The Four-Layer "1 + 1 > 2" Leapfrog Architecture (`dsh-antigravity-mcp-bridge` / `dsh-janus`)

DSH already ships `@deepseek-ai/dsh-mcp-client` (`McpClientHost`, `toolLoading: 'on-demand'`), `@deepseek-ai/dsh-experimental-computer-use-cua-driver-mcp`, and `dsh --profile cua-mcp` (`[Ecosystem Survey — Dec 2026 DSH Audit]`). By combining Antigravity's dual-channel CUA ergonomics with DSH's persistent PTC `run_code` REPL and DeepSeek Disk KV Cache, **Janus-DSH outperforms both standalone clients**:

1. **Layer 1 — Unified Config Single-Point Hot-Sync**: Watch `~/.gemini/config/mcp_config.json` and `.mcp.json` (last-wins precedence), strip secret env vars, reject shell metacharacters, and hot-mount across `web`, `desktop`, and `acp` profiles.
2. **Layer 2 — Byte-Frozen Prefix + `on-demand` Stubs + 11-Core-Tool Pruning**: Keep `System + Tools` byte-identical across turns (`prefixDriftBytes === 0`), exposing `<= 160`-char `mcp__<server>__load_tools` stubs and compacting `cua-driver` to `11` high-frequency AX actions (`90.46%` initial schema token reduction measured locally).
3. **Layer 3 — Dual-Channel Ghost-Worker + Live DOM Verification inside PTC Batching**: Execute N-step GUI interactions via background `element_token` Ghost Worker (`0` focus steals, `0` screenshot bytes) + semantic CDP/DOM assertions inside a **single** PTC round-trip (`92.31%` round-trip drop, `75.63%` output token drop, `96.54%` latency drop on a 12-step form benchmark), wrapped by a cross-session `WindowMutexManager` and pre-action `StateSnapshotManager` atomic rollback.
4. **Layer 4 — Wildcard Ergonomics + Host Risk Gates + Empty-AX Vision Bypass**: Allow `mcp(cua-driver/*)` while escalating `payment`, `credentials`, and `destructive` actions (`100%` escalation verified), and automatically recover empty-AX canvases via `AttachmentAdmissionGateway`.

---

## 5. DeepSeek Strategic Hiring & DSec / Agentic RL Alignment

### Timeline & Strategic Signals (`[Ecosystem Survey — Dec 2026 DSH Audit]`)
- **Mar–May 2026**: Cui Tianyi joins and builds the DeepSeek Harness engineering team.
- **Jun–Aug 2026**: `~RMB 51B` + `~RMB 50B` financing (STAR Market 5th standard alignment; API pricing raised up to `11x`), followed by MIT open-sourcing of `dsh` on **Aug 13, 2026**.
- **Sep 7, 2026**: `150`-headcount **DSec (DeepSeek Elastic Compute)** expansion building Rust infrastructure (`Apiserver`, `Edge`, `Watcher`) over **3FS** to orchestrate tens of thousands of micro-VM/container sandboxes for **DeepSeek-V5 Agentic RL** trajectories.
- **Dec 1–2, 2026**: Targeted hiring for chip EDA/compiler, security, game, and embodied Agent data roles plus Ningxia Zhongwei compute node operations, alongside **Creator Mode** / `Frontier` researcher roles aligned with self-evolving Cordis loops (`dsh-rsi`, `dsh-evokit`).

### Contributor Leverage Mapping
1. **Open Frontend + Hosted Cloud Funnel**: DeepSeek gives away MIT `dsh` to defeat IDE/client lock-in while monetizing heavy 7x24 and enterprise workloads on hosted DSec. Contributions that harden local-to-cloud parity (zero-trust pairing, KV-cache-preserving routing, clean MCP config sync) directly accelerate DSH adoption.
2. **Clean Agentic RL Trajectories for DeepSeek-V5**: RL rollouts on messy desktop environments fail silently when concurrent windows collide or failed runs leave dirty UI state. **Window Mutex + Pre-Action Snapshot Rollback + Live DOM Verification** turn desktop automation into deterministic, verifiable, resettable RL environments (`ROLLED_BACK` to exact `stateHash`).
3. **Low-Cost Inference Economics**: Under `11x` API pricing, eliminating screenshot bloat (`2,211,840` -> `0` bytes) and preserving DeepSeek Disk KV Cache (`0` byte prefix drift) translates directly into unit-economics viability for 7x24 Creator Mode agents (`dsh-rsi`, `dsh-evokit`).

---

## 6. Weighted ROI × Feasibility × Strategic-Alignment Scoring Matrix

**Scoring Formula**: `Weighted Score = 0.35*(Impact/ROI) + 0.25*(Feasibility) + 0.25*(DSec/V5 Alignment) + 0.15*(Ecosystem Diff)`
*(Each criterion scored `1`–`10`; `P0 >= 8.50`, `P1 = 7.50–8.49`, `P2 < 7.50`.)*

| Candidate Initiative | Impact / ROI (`35%`) | Feasibility (`25%`) | DSec / V5 Alignment (`25%`) | Ecosystem Diff (`15%`) | Weighted Score | Priority Tier |
|---|---|---|---|---|---|---|
| **1. Antigravity MCP + Dual-Channel PTC CUA Bridge (`dsh-janus` Core)** | `9.5` | `8.5` | `9.5` | `9.5` | **`9.25`** | **P0 (Flagship)** |
| **2. Text-Main + Vision-Bypass Admission Gateway (`#5267`/`#6145`/`#588`)** | `9.0` | `9.5` | `8.0` | `8.5` | **`8.80`** | **P0** |
| **3. Window Mutex + Snapshot Rollback + Clean RL Trajectory Emitter** | `8.0` | `8.5` | `10.0` | `9.0` | **`8.78`** | **P0** |
| **4. Zero-Trust Loopback Pairing Daemon (`#9449`) + Risk Gate** | `8.5` | `9.0` | `8.5` | `8.0` | **`8.55`** | **P0** |
| **5. Intel Mac (`darwin-x64`) Packaged Client + Preflight (`#842`)** | `8.0` | `8.0` | `6.5` | `8.5` | **`7.70`** | **P1** |
| **6. KV-Cache-Preserving Cross-Subscription Quota Router** | `8.5` | `7.0` | `8.0` | `8.0` | **`7.93`** | **P1** |
| **7. Linux `AT-SPI2` CUA Driver (`cua-mcp` Parity)** | `8.0` | `6.5` | `9.0` | `8.0` | **`7.88`** | **P1** |
| **8. Capability-Based Cordis Plugin V8 Isolate Sandbox** | `8.5` | `5.5` | `8.5` | `8.0` | **`7.68`** | **P1** |
| **9. Native JetBrains ACP Deep Plugin (`#8107`)** | `7.0` | `6.5` | `6.0` | `7.5` | **`6.70`** | **P2** |
| **10. E2EE Multi-Device Session Roaming (`#2520`)** | `6.0` | `5.0` | `5.5` | `7.5` | **`5.85`** | **P2** |

*Verification of calculations*:
- Row 1: `0.35(9.5) + 0.25(8.5) + 0.25(9.5) + 0.15(9.5) = 3.325 + 2.125 + 2.375 + 1.425 = 9.25`
- Row 2: `0.35(9.0) + 0.25(9.5) + 0.25(8.0) + 0.15(8.5) = 3.150 + 2.375 + 2.000 + 1.275 = 8.80`
- Row 3: `0.35(8.0) + 0.25(8.5) + 0.25(10.0) + 0.15(9.0) = 2.800 + 2.125 + 2.500 + 1.350 = 8.775 -> 8.78`
- Row 4: `0.35(8.5) + 0.25(9.0) + 0.25(8.5) + 0.15(8.0) = 2.975 + 2.250 + 2.125 + 1.200 = 8.55`
- Row 5: `0.35(8.0) + 0.25(8.0) + 0.25(6.5) + 0.15(8.5) = 2.800 + 2.000 + 1.625 + 1.275 = 7.70`
- Row 6: `0.35(8.5) + 0.25(7.0) + 0.25(8.0) + 0.15(8.0) = 2.975 + 1.750 + 2.000 + 1.200 = 7.925 -> 7.93`
- Row 7: `0.35(8.0) + 0.25(6.5) + 0.25(9.0) + 0.15(8.0) = 2.800 + 1.625 + 2.250 + 1.200 = 7.875 -> 7.88`
- Row 8: `0.35(8.5) + 0.25(5.5) + 0.25(8.5) + 0.15(8.0) = 2.975 + 1.375 + 2.125 + 1.200 = 7.675 -> 7.68`
- Row 9: `0.35(7.0) + 0.25(6.5) + 0.25(6.0) + 0.15(7.5) = 2.450 + 1.625 + 1.500 + 1.125 = 6.70`
- Row 10: `0.35(6.0) + 0.25(5.0) + 0.25(5.5) + 0.15(7.5) = 2.100 + 1.250 + 1.375 + 1.125 = 5.85`

---

## 7. Concrete 30 / 60 / 90-Day Execution Plan

### Days 1–30: Ship P0 Core & Reproducible Verification
- **Deliverables**:
  - Publish `dsh-janus` clean-room prototype (`@janus-dsh/mcp-bridge`, `@janus-dsh/dual-channel-cua`, `@janus-dsh/multimodal-gateway`, `@janus-dsh/intel-mac-launcher`) with `benchmarks/rubric-harness.ts`.
  - Submit targeted upstream DSH RFCs/PRs anchored to verified issues: Vision-Bypass admission fix (`#5267`, `#6145`, `#588`), Scoped Loopback Pairing RFC (`#9449`), and Lazy `on-demand` Prefix-Freeze + 11-tool `cua-driver` preset.
- **Exit Gate**: `bun test`, `bun run benchmarks/rubric-harness.ts` (`5/5` PASS), and `bun run scripts/typecheck-bundle.ts` (`0` external deps).

### Days 31–60: Live Cordis Adapter, Intel Mac (`darwin-x64`) & Linux `AT-SPI2` Parity (P1)
- **Deliverables**:
  - Wire `ConfigHotSyncManager`, `LazyToolRegistry`, and `AttachmentAdmissionGateway` into live Cordis plugins (`cordis.patch.yml`) against `dsh 0.2.3-alpha.4+`.
  - Ship signed/notarized `dsh-desktop-intel-x64` launcher (`x86_64` Swift AX helper + zero-spawn preflight + scoped pairing daemon) resolving `#842`.
  - Implement Linux `AT-SPI2` backend behind `CuaEnvironmentDriver` and benchmark real OSWorld / live browser form tasks against native Antigravity (`agy`) and Claude Opus 5.5.

### Days 61–90: DSec Trajectory Exporter, Quota Router & Sandbox Hardening (P1 -> P2)
- **Deliverables**:
  - Export `(preSnapshotHash, ptcBatch, domVerification, rollbackStatus)` records as deterministic Agentic RL trajectory bundles compatible with DSec sandbox runners.
  - Layer a KV-Cache-Preserving Quota Router atop `LazyToolRegistry`'s immutable `FrozenPrefixSnapshot` so 5h/weekly quota failovers never invalidate DeepSeek Disk KV Cache.
  - Prototype V8 Isolate / Worker capability sandboxing for untrusted Cordis plugins and evaluate JetBrains ACP deep integration (`#8107`) on top of `ScopedPairingManager`.
