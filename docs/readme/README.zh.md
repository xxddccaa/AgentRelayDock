# AgentRelayDock

**面向持久 AI 编码智能体与跨模型 8+2 接力的透明化、人类门禁研发驾驶舱。**

**[English](../../README.md) | 简体中文**

[文档导航](../agent-relay-dock/README.md) · [上手指南](../agent-relay-dock/02-user-guide-and-management-bot.md) · [架构原理](../agent-relay-dock/03-architecture-and-glossary.md) · [自托管指南](../self-hosting/SELF_HOSTING.md) · [CLI 与守护进程](../cli/CLI_AND_DAEMON.md) · [贡献指南](../../CONTRIBUTING.md) · [许可协议](../../LICENSE) · [来源声明](../../NOTICE)

> **AgentRelayDock** 是基于 **Multica** 源码独立演进的公开项目。它在保留 Multica 的任务（Issue）、项目、小队（Squad）与多端协作能力的基础上，新增透明执行工作台、服务端持久化 8+2 跨 AI 接力与 B1/B2 门禁、有序研发队列、晨报视图、健康中控面板以及本地自开发工具链。本项目不再向历史 fork 维护或推送；详见[来源声明与许可协议](#来源声明与许可协议)。

---

## AgentRelayDock 是什么？

把多个编码智能体散落在不同的终端标签页里很容易失控：执行过程像黑盒，会话重启丢上下文，人类每天都在不同工具之间搬运 diff 和复述需求。

AgentRelayDock 把 AI 编码智能体和人类队友放进同一个工作区，所有运行记录、会话回执、决策、评审结论与代码 diff 都锚定在同一个任务（Issue）下——并且运行在你自己掌控的机器与账号上。

在 Multica 既有能力之上，它补齐了三层透明控制面：

1. **P1 — 看得见、插得进**：在 Issue 页面直接查看实时步骤、工具调用、由 Daemon 回执校验的会话续用状态与工作目录，运行中可随时插话（Steer）而不必从头重来。
2. **P2 — 8+2 跨 AI 自动接力与红线门禁**：由服务端持久化状态机驱动“编码 ↔ 评审”循环，把局部技术取舍交给队长代决，把重大风险严格留给人类拍板。
3. **P3 — 多任务并行编排与可观测**：在一张看板和一套 CLI 桥里完成队列排序、多工位并行、晨报复盘、健康巡检与多沙箱合并发版。

---

## 核心特性

### P1 — 透明工作台

- **实时工具流与执行日志**：在任务页直接查看带时间戳的工具调用、命令输出、报错以及实时 `workflow_step` 进度。
- **可校验的会话续跑**：基于 Daemon 真实回执（`task_context_receipt`）展示脱敏后的 `session_id`、相对工作目录、分支与真实会话模式（`Resumed` / `Fresh`），拒绝把新开会话伪装成续跑。
- **运行中 Steer 与重跑控制**：智能体运行期间直接 **Steer** 插话，消息进入当前运行而不必等下一轮；支持停止以及按原会话 **Continue** 或切换 **Fresh session** 重跑。
- **私有项目脱敏**：对 `restricted` 私有项目严格脱敏路径与占用信息。

### P2 — 8+2 跨 AI 接力与 B1/B2 门禁

- **服务端持久化 8+2 状态机**：由 `issue_relay_run` / `issue_relay_decision` 驱动“编码 ↔ 评审”闭环——第 1–8 轮续会话迭代，第 9 轮强制新开会话全量重审，第 10 轮终审收口。
- **B1 队长代决（人类可随时 Override）**：模块边界内的可逆取舍自动升级给绑定的 Lead Agent 对照仓库规格裁决并留下审计记录；人类随时可以推翻覆盖。
- **B2 人类红线门禁**：涉及架构、安全、破坏性操作或越界的决策会立即挂起接力、推送 Inbox 告警，必须由人类明确拍板后才继续。
- **APPROVE 后全量测试门禁与交付卡片**：评审通过后自动进入 `full_testing`，失败回炉修复，全绿后产出带结构化 diff 统计与可折叠 unified diff 预览的交付卡片。
- **角色与 CLI 解耦**：队长 / 开发 / 评审角色绑定到 Agent，不写死 CLI；可自由混编 `claude`、`codex`、`agy` 及其他受支持的本地运行时。
- **瞬态容错与预算护栏**：网络抖动和限流失败自动重试且不消耗接力轮次，同时支持接力预算护栏。

### P3 — 有序队列、多工位并行、晨报视图与健康中控面板

- **有序研发队列（Ordered Relay Queue）**：在总览弹窗查看当前运行队首与排队任务，支持调整优先级（置顶 / 上移 / 下移）或跳过条目以释放下游依赖；同时提供 Management MCP 工具接口。
- **多工位并行开发**：支持为 Agent 配置**并行任务数**并发上限，配合一键**克隆并行工位**（自动预填同运行时、模型与提示词）与多沙箱 / git worktree，实现多 Issue 并行推进。
- **晨报视图（Morning Digest）**：在总览弹窗切换至**晨报**视图（支持 `12h` / `24h` / `7d` / `All` 时间窗口），汇总已通过交付、返工（`R>1`）、待拍板 B2 红线、失败/暂停告警、待签收交付及成本/Token 统计，支持一键**复制 Markdown**（与 `dock-bridge.mjs digest` 对应）。
- **健康中控面板（Dock Health）**：可折叠面板实时呈现运行时在线/总数比例、心跳状态、活跃任务数、孤儿/B2 数量以及本地目录锁（占用者、等待队列及私有任务脱敏）。
- **依赖流水线与批量签收**：提供带环检测的依赖阶段视图（Pipeline DAG），并支持对已通过交付批量确认收口至 Done。

---

## 快速上手：本地安装与自开发流程

AgentRelayDock 将工具链、运行状态、数据库、日志与凭据统一外置到仓库外的 `$HOME/.local/share/agentrelaydock/`（可通过 `DOCK_RUNTIME_HOME` 或 `AGENTRELAYDOCK_RUNTIME_HOME` 覆盖）。

### 环境要求

- **操作系统**：macOS 或 Linux
- **工具链**：[Node.js](https://nodejs.org/) `>=22`、[pnpm](https://pnpm.io/) `10.28.2`、[Go](https://go.dev/) `1.26.9`、PostgreSQL 17 客户端与服务端二进制、`git`、`curl`、`make`、`tar`、`lsof`
- **智能体 CLI**：在运行守护进程的机器上安装并登录至少一个[受支持的智能体 CLI](#支持的智能体-cli)（AgentRelayDock 只负责驱动，不内置模型或账号）

### 1. 一键幂等本地安装与自检

```bash
# 仅检查工具链与现有运行目录状态，不做写入
bash scripts/dock-install.sh --check-only

# 初始化隔离运行目录、PostgreSQL 17 集群、env 配置、依赖并构建发布首版
bash scripts/dock-install.sh
# （等价 Make 目标）
make dock-install
```

`scripts/dock-install.sh` 会自动跳过已就绪步骤，对密钥目录设置 `0700`、环境文件设置 `0600`，保留代理变量并豁免 `localhost,127.0.0.1,::1`；绝不打印密钥，也不会擅自调用真实 AI CLI。

### 2. 构建、晋升与多沙箱合并发版

本地稳定版始终运行运行目录下已完成构建的**生产发布快照**，浏览网页不会触发按访问编译或热更新：

```bash
# 基于当前提交构建 release 快照
make dock-build

# 排空在途任务、备份、迁移、原子切换并执行健康门禁
make dock-promote ARGS="--drain-timeout 120"

# 查看当前/上一版 release、各组件真实身份与漂移
make dock-status

# 将已验收的多个干净沙箱按序 rebase/合并到 main，可选晋升与清理
make dock-ship SLUGS="<slug1> <slug2>" ARGS="--yes --cleanup"
```

相关 Make 目标：`make dock-start`、`make dock-stop`、`make dock-rollback ARGS="--restore-db <backup>"`、`make sandbox-create SLUG=<name>`、`make sandbox-up SLUG=<name>`、`make sandbox-test SLUG=<name>`、`make sandbox-destroy SLUG=<name>`。

### 3. 使用 `dock-bridge` 巡检、接入外部项目与操控接力

先加载运行环境，使 `dock-bridge.mjs` 自动读取本地 profile 与代理豁免配置：

```bash
source "$HOME/.local/share/agentrelaydock/activate.sh"

# 检查 API 连通性、凭据、8+2 团队与项目绑定
node scripts/dock-bridge.mjs doctor

# 外部项目一键接入（探测技术栈、可选创建 worktree、输出 6 段任务书模板）
node scripts/dock-bridge.mjs onboard --repo /path/to/repo --dry-run
node scripts/dock-bridge.mjs onboard --repo /path/to/repo --create-worktree feat-example

# 向智能体提问或派发任务（可选同步等待本次运行结束）
node scripts/dock-bridge.mjs ask --to <agent> --project <project> --title "<title>" --body "<task>" --wait

# 监听接力任务直至通过、B2 阻塞、失败或孤儿
node scripts/dock-bridge.mjs watch --issue <REF> --notify-macos

# 输出近期接力活动、告警、待办 B2/交付与汇总统计
node scripts/dock-bridge.mjs digest --since 12h
```

更多 `dock-bridge.mjs` 子命令：`bootstrap`、`rebind`、`relays`、`metrics`、`resolve-b2`（需显式传入 `--confirm-human-approval`）。执行 `node scripts/dock-bridge.mjs --help` 查看完整参数与退出码。

### 4. 源码目录开发

在主 checkout 或 worktree 内直接调试源码，详见 [CONTRIBUTING.md](../../CONTRIBUTING.md)：

```bash
make up      # 启动受管环境（默认生产构建 Web）
make status  # 查看运行状态
make down    # 停止服务并保留数据
```

---

## 支持的智能体 CLI

AgentRelayDock 不自带模型。本地守护进程会自动探测并驱动你已安装、已登录的智能体 CLI：

| Provider | CLI | Provider | CLI |
| --- | --- | --- | --- |
| Claude Code | `claude` | OpenAI Codex | `codex` |
| Cursor Agent | `cursor-agent` | GitHub Copilot CLI | `copilot` |
| OpenCode | `opencode` | OpenClaw | `openclaw` |
| Hermes | `hermes` | Pi | `pi` |
| Antigravity | `agy` | CodeBuddy | `codebuddy` |
| DevEco Code | `deveco` | Grok | `grok` |
| Kimi | `kimi` | Kiro CLI | `kiro-cli` |
| Qoder CLI | `qodercli` | Qoder CN | `qoderclicn` |
| Qwen Code | `qwen` | QwenPaw | `qwenpaw` |
| Reasonix | `reasonix` | Trae CLI | `traecli` |
| DeepSeek Harness | `dsh` | Oh-My-Pi | `omp` |
| MiniMax Code | `mcode` | Dim | `dim` |
| 华为云 CodeArts | `codearts` | ZeroClaw | `zeroclaw` |
| Muse Code | `muse` | Devin CLI | `devin` |
| Amp | `amp` | Factory Droid | `droid` |
| ZCode | `zcode` / ZCode Desktop | | |

不支持 Gemini CLI，它已从内置工具中移除。

---

## 架构

```
   Web（浏览器）        桌面端（Electron）        移动端（Expo · 延期）
         │                      │                          │
         ▼                      │                          │
  ┌──────────────┐              │                          │
  │   Next.js    │              │                          │
  │  页面与 API  │              │                          │
  │     代理     │              │                          │
  └──────┬───────┘              │  HTTP(S) + WebSocket     │
         ▼                      ▼                          ▼
  ┌───────────────────────────────────────────────────────────┐   ┌───────────────┐
  │                 Go 后端（Chi + WebSocket）                │──>│ PostgreSQL 17 │
  │         8+2 接力状态机 · B1/B2 门禁 · 有序队列            │   └───────────────┘
  └─────────────────────────────┬─────────────────────────────┘
                                │  通过 WebSocket 下发运行
                        ┌───────┴────────┐
                        │    守护进程    │  紧挨着你的本地仓库与 worktree 运行
                        └───────┬────────┘
                                │  拉起
              ┌─────────────────┴──────────────────┐
              │  Claude Code · Codex · agy · …     │
              └────────────────────────────────────┘
```

| 目录 | 职责 |
| --- | --- |
| `server/` | Go 后端（Chi、sqlc、WebSocket）、8+2 接力状态机、B1/B2 门禁、队列与健康接口 |
| `packages/core/` | 无界面逻辑、API 客户端、zod schema、TanStack Query hooks 与共享 Zustand stores |
| `packages/ui/` | 基础 UI 原语与语义化设计令牌 |
| `packages/views/` | Web/桌面共享页面、透明工作台、接力总览、队列、晨报与健康面板 |
| `apps/web/` | Next.js 16 App Router 前端与 API 代理 |
| `apps/desktop/` | Electron 桌面端，复用 Web UI 包 |
| `apps/mobile/` | 独立 Expo / React Native 客户端（Android 第一版延期，详见 [apps/mobile/README.md](../../apps/mobile/README.md)） |
| `apps/docs/` | Fumadocs 文档站 |
| `scripts/` | `dock-install.sh`、`dock-engine.sh`、`dock-bridge.mjs` 及校验脚本 |

---

## 文档导航

| 主题 | 文件 |
| --- | --- |
| AgentRelayDock 文档总览 | [docs/agent-relay-dock/README.md](../agent-relay-dock/README.md) |
| 最初构想、需求对齐与实践标尺 | [docs/agent-relay-dock/01-vision-and-alignment.md](../agent-relay-dock/01-vision-and-alignment.md) |
| 从零上手指南与 Management Bot 实战 | [docs/agent-relay-dock/02-user-guide-and-management-bot.md](../agent-relay-dock/02-user-guide-and-management-bot.md) |
| 系统架构、核心名词与流转机制 | [docs/agent-relay-dock/03-architecture-and-glossary.md](../agent-relay-dock/03-architecture-and-glossary.md) |
| 提示词注入与运行时接线白盒揭秘 | [docs/agent-relay-dock/04-prompts-and-runtime-wiring.md](../agent-relay-dock/04-prompts-and-runtime-wiring.md) |
| 自托管指南（英文） | [docs/self-hosting/SELF_HOSTING.md](../self-hosting/SELF_HOSTING.md) |
| CLI 与守护进程指南 | [docs/cli/CLI_AND_DAEMON.md](../cli/CLI_AND_DAEMON.md) · [docs/cli/CLI_INSTALL.md](../cli/CLI_INSTALL.md) |
| 贡献指南与 worktree 开发 | [CONTRIBUTING.md](../../CONTRIBUTING.md) |
| 移动端客户端说明 | [apps/mobile/README.md](../../apps/mobile/README.md) |
| 智能体与仓库工程规则 | [AGENTS.md](../../AGENTS.md) |

---

## 来源声明与许可协议

AgentRelayDock 是基于 **Multica**（Copyright 2025–2026 Index Labs (Hong Kong) Limited）独立演进的公开项目，不向历史 Multica fork 维护或推送更改。

本项目遵循 [LICENSE](../../LICENSE) 中的许可条款（并入 Apache License 2.0 全文以及继承自 Multica License 的附加条件）。署名与来源声明保留在 [NOTICE](../../NOTICE) 中，该文件不修改许可协议正文。
