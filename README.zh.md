# dsh-janus

[English](README.md) | 中文

[![CI](https://github.com/lastkimi/dsh-janus/actions/workflows/ci.yml/badge.svg)](https://github.com/lastkimi/dsh-janus/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Zero External Dependencies](https://img.shields.io/badge/dependencies-0-brightgreen.svg)](scripts/typecheck-bundle.ts)

**面向 [DeepSeek Harness (`dsh`)](https://github.com/deepseek-ai/deepseek-harness) 的零外部依赖架构增强插件：零漂移 MCP KV-Cache 护盾、双通道 Chrome CDP Computer Use（单轮 PTC + `0` 焦点抢占）、纯文本模型 Vision-Bypass 识图破壁网关，以及面向 Agentic RL 的原子状态回滚引擎。**

---

## 为什么做 `dsh-janus`？

DeepSeek Harness（`dsh`）拥有强大的 Cordis 微内核和持久化 **PTC（`run_code`）** 批处理循环，但日常重度使用面临三大痛点：

1. **MCP Schema 膨胀与 Disk KV Cache 失效**：挂载多个 MCP 服务器会直接塞入上万 Token 的工具定义；工具列表或模型路由一变动，前缀缓存立刻失效并触发 Cold Prefill 高额计费。
2. **多模态「纯文本默认陷阱」（`#5267`、`#6145`、`#588`）**：`llm-deepseek` 与 `llm-pi-ai` 默认 `inputModalities: ["text"]`，导致传截图、PDF 或操作 `<canvas>` 画布时直接报错 `MODEL_DOES_NOT_SUPPORT_IMAGES`。
3. **浏览器 / CUA 轮次与焦点税**：传统截图循环动辄 10+ 轮对话、耗费数 MB 截图 Token 且不断抢占鼠标焦点；而原生 `dsh-cua` 缺少本地已登录 Chrome 的实时 DOM/Console 闭环校验与失败自动回滚。

`dsh-janus` 将 **类 Antigravity 的后台双通道（零抢焦点 Ghost Worker + CDP DOM/Console/Network 校验）** 完整塞进 **DSH 单轮 PTC 批处理**，且全仓 **零第三方 npm 依赖**，失败时自动恢复远端表单与本地精确 `stateHash`。

---

## 四层架构总览

```text
+-----------------------------------------------------------------------------+
| Layer 1: 配置热同步与密钥脱敏                      (@janus-dsh/mcp-bridge)  |
|  - 合并 mcp_config.json + .mcp.json（后写覆盖，零子进程派生校验）           |
|  - 自动脱敏 *_KEY / sk-* / ghp_* 密钥；拦截一切 Shell 元字符注入            |
+-----------------------------------------------------------------------------+
| Layer 2: 字节级冻结 KV 前缀与懒加载桩              (@janus-dsh/mcp-bridge)  |
|  - <= 160 字符 mcp__<server>__load_tools 桩 + 11 个高频 CUA 核心原语        |
|  - 不可变 FrozenPrefixSnapshot -> 跨轮次 0 字节 KV 前缀漂移                 |
+-----------------------------------------------------------------------------+
| Layer 3: 双通道 Chrome CDP + 互斥锁原子回滚        (dual-channel + cdp)     |
|  - 后台 element_token 投递 + 同轮次 Chrome CDP 实时 DOM/Console/网络断言    |
|  - 单轮 PTC 批处理（0 次焦点抢占、0 字节截图开销）                          |
|  - WindowMutexManager 跨会话互斥 + 远端 DOM / 本地 SHA-256 状态原子回滚     |
+-----------------------------------------------------------------------------+
| Layer 4: Vision-Bypass 破壁与零信任配对            (multimodal + launcher)  |
|  - 原生多模态 -> Sidecar Vision MCP -> 本地 OCR 兜底 + 空 AX 画布恢复       |
|  - 反混淆风险门禁（支付/凭证/破坏性操作）+ 仅限环回的 jdp_* 作用域配对令牌   |
+-----------------------------------------------------------------------------+
```

---

## 本地实测评测门禁（`5 / 5` 全部通过）

单条命令在本地 `Bun` 或构建后的 `Node.js` 环境直接复现全部量化指标：

```bash
bun run rubric
# 或构建后使用 Node.js 运行：
node lib/cli.js rubric --json
```

| 门禁指标 | 验收阈值 | 本地实测结果（`darwin/x64`, `Bun 1.3.4`） | 状态 |
|---|---|---|---|
| **`kv_prefix_and_lazy_overhead`** | `prefixDriftBytes === 0`、桩 `<= 160` 字符、Token 降幅 `>= 60%` | `58` 个工具压缩至 `14` 项静态定义（`3` 桩 + `11` 核心工具）；Schema Token `11,640` -> `1,111`（**降幅 `90.46%`**）；最长桩 `160` 字符；`0` 字节漂移 | **PASS** |
| **`ptc_dual_channel_12_step`** | 往返降幅 `>= 85%`、输出降幅 `>= 60%`、`0` 截图、`0` 抢焦点 | `12` 步（`11` 步 CUA + `1` 步 `dom_verify`）；往返 `13` -> `1` 轮（**降幅 `92.31%`**）；输入 Token `42,250` -> `756`（**`98.21%`**）；输出 `1,235` -> `301`（**`75.63%`**）；`0` 字节截图；`0` 次抢焦点；耗时 `5,460 ms` -> `189 ms`（**`96.54%`**） | **PASS** |
| **`mutex_and_rollback`** | `100%` 并发冲突拦截、失败自动 `ROLLED_BACK`、`100%` `stateHash` 还原 | `3 / 3` 并发写锁冲突拦截（**`100%`**）；步骤 `2` 触发 `DOM_VERIFICATION_FAILED` 后原子回滚至精确动作前 `stateHash`（`0084e678ce3ccae1`） | **PASS** |
| **`text_default_vision_bypass`** | `100%` 附件准入、Sidecar + OCR 兜底 + PDF + 空 AX 恢复 | `4 / 4` 场景全部准入（**`100%`**）：`["text"]` PNG -> `SIDECAR_VISION_MCP`、`[]` JPEG 离线 -> `LOCAL_OCR_FALLBACK`、PDF -> `SIDECAR_VISION_MCP`、空 AX 画布恢复 `2` 个元素 | **PASS** |
| **`zero_trust_pairing_and_risk_gate`** | `100%` 高危动作升级、`100%` 非环回与越权拒绝、`0` 密钥泄漏 | `mcp(cua-driver/*)` 通配放行普通点击，`3 / 3` 混淆版支付/凭证/删库探针 `100%` 拦截；`4 / 4` 非环回地址与 `4 / 4` 越权作用域拒绝；`0` 密钥泄漏 | **PASS** |

---

## 快速上手

### 1. 运行全套测试、零依赖审计与 Node.js 构建

```bash
git clone https://github.com/lastkimi/dsh-janus.git
cd dsh-janus

# 运行单元测试、真实 WebSocket CDP 测试、Cordis 插件与安全对抗回归测试
bun test

# 静态 AST 导入审计（0 外部依赖）与打包验证
bun run typecheck-bundle

# 构建可直接在 Node.js 运行的 ESM 产物至 lib/
bun run build
node lib/cli.js doctor --json
node lib/cli.js rubric --json
```

### 2. 挂载到本机 DeepSeek Harness（`dsh`）与 Chrome CDP

1. 使用环回调试端口启动本机 Chrome（继承你已登录的浏览器会话）：
   ```bash
   "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
     --remote-debugging-port=9222 \
     --remote-debugging-address=127.0.0.1
   ```
2. 生成 `cordis.patch.yml` 配置片段并粘贴到 `~/.dsh/profiles/web/cordis.patch.yml`：
   ```bash
   node lib/cli.js print-patch --cdp-port 9222
   ```

---

## 演进路线（`v0.1` -> `v1.0`）

- **`v0.1`（当前已发布）**：零外部依赖 MCP KV-Cache 护盾、Vision-Bypass 识图破壁网关、环回 Chrome CDP 双通道 PTC 桥接、Cordis 插件入口与 `dsh-janus` CLI。
- **`v0.2`**：一键写入 `dsh` profile 安装器 + 多标签页 CDP 目标路由 + `dsh-janus doctor --fix`。
- **`v0.3`**：不破坏前缀缓存的跨订阅额度自动故障转移路由 + 可选 Intel Mac `x86_64` / Linux `AT-SPI2` 原生辅助桥。
- **`v1.0`**：面向 DSec / DeepSeek-V5 的确定性 Agentic-RL 轨迹打包导出器（`(preSnapshotHash, ptcBatch, domVerification, rollbackStatus)`）。

## 文档与上游 RFC

- **DSH 优化路线图**：[docs/DSH_OPTIMIZATION_ROADMAP.md](docs/DSH_OPTIMIZATION_ROADMAP.md)
- **GitHub 差异化战略组合**：[docs/GITHUB_SHOWCASE_PORTFOLIO.md](docs/GITHUB_SHOWCASE_PORTFOLIO.md)
- **可提交至官方仓库的 RFC 草案**：[docs/UPSTREAM_RFC_PLAYBOOK.md](docs/UPSTREAM_RFC_PLAYBOOK.md)

## License

MIT © 2026 [lastkimi](https://github.com/lastkimi)
