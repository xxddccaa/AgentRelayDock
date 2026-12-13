# AgentRelayDock 当前状态

- 当前阶段：**P1 → P2 → P3 与方向 1-5 全部交付**，已原子升级至稳定版 `<stable-env>`，本地可顺畅交付使用（**未推送远端**）。
- 目标：独立公开项目，保留任务（Issue）、项目和机器人协作；分 P1（去黑盒与人工插入）→ P2（8+2 跨 AI 接力与 B1/B2 门禁）→ P3（多任务阻塞看板）→ Management Bot 8+2 编排接入推进，现已全部落地闭环。
- 基线：本地 `main` **`154f77cea`**（已整合删除 `apps/storybook` 与多余多语种精简，仅保留 `en` / `zh-Hans`）。当前开发分支 `selfdev/relay-manager-brief-template` 基于该提交。
- 项目远端：`agentrelaydock`；`main` 跟踪其 `main`，未获授权不推送远端。`fork` / `upstream` 仅作历史参考。
- 架构状态：**【已确认并全部落地】**（2026-12-09，`decisions/0004-transparent-workbench-and-8-2-relay.md`）：原地升级 Issue 透明工作台、复用 `task_supplement` / `RerunTaskByUser` / `issueworkflow`、服务端 8+2 状态机与 B1 总控代决 / B2 人类红线、以及工作区看板与总览筛选。
- 研发执行流：默认高性价比 8+2 团队配比——
  - 开发工程师：`claude` Runtime + `deepseek-v4.1-flash`（`xhigh`）；
  - 评审工程师：`xdcode` Runtime + `<reviewer-model>`（`xhigh`）；
  - 管理 AI / 研发小队队长：`antigravity` 高推理模型。
  日常只跑相关定向测试，拿到 `APPROVE` 后跑全量并重建生产 Web 验收。
- Android 状态：延期；以后提供与 Multica 网页相同的操作能力，不额外扩展命令审批系统。
- 执行状态：Daemon 可运行假 Claude 和复用 Codex 协议的 xdcode。P1 透明工作台支持实时 `session_id`（路径型 `sess-<hash6>` 脱敏）、`session_mode`（`task_context_receipt` 真相）、`relative_work_dir`、`Steer` 与 `Continue` / `Fresh session` 重跑，`restricted` 私有项目严格脱敏。
- 流程状态：P2 与 P3 及 Management Bot Relay 扩展已全部合入：`issue_relay_run` / `issue_relay_decision`（迁移 `785~788`）、8+2 状态机、B1 总控代决与人类 Override、B2 人类红线与 `relay_b2_blocked` Inbox 告警、`APPROVE` 后 `full_testing` 回炉与 PASS、`GET /api/workspaces/{id}/relays`、看板角标与总览抽屉，以及 Management MCP/CLI 的 21 个管理工具（含 `relay_list/get/start/pause/resume`，B2 红线严格保留人类专属）。
- 验证状态：稳定版 `<stable-env>` 的 API（`:18429`）、生产 Web（`:13349`）与本地 Daemon 均已基于当前提交运行；P1/P2/P3 与 Management Relay 工具集均获 `VERDICT: APPROVE`，全量类型检查、Lint、`@multica/core` / `@multica/views` 与顺序全量 Go 测试全绿，并跑通 Playwright 接力 E2E；未推送远端。
- 配置状态：工具、依赖与索引、缓存、凭据及数据库外置。运行目录统一为 `$HOME/.local/share/agentrelaydock/`。
- Git 状态：用户已确认 `.agent-forge/` 随项目进入 Git，不加入忽略规则；按阶段本地提交，未获同意不推送远端。

## 当前任务

- 当前看板：**16 done / 2 cancelled / 0 stale**，无阻塞进行中的开发任务。
- 已完成归档：`changes/archive/2026-12-09-p1-transparent-workbench/change.md`、`changes/archive/2026-12-09-p2-relay-and-b1-b2-gate/change.md`、`changes/archive/2026-12-09-p3-relay-board-view/change.md`。
- 前序待归档记录：`2026-12-07-remove-cloud-promotion`、`2026-12-07-local-runtime-management`、`2026-12-07-runtime-model-pricing`、`2026-12-08-xdcode-runtime`。

## 有效关键决策

1. 以 Multica 当前代码为基础独立演进，不继续维护旧 fork；保留来源声明和现有包边界；有效决策为 `decisions/0002-clarified-development-scope.md`，0001 已被替代。
2. 会话可由用户选择续用或新开，Issue 目录默认续用；原生常驻优先，zellij 接入与定制先评估再决定。
3. 角色绑定 Agent，不绑定特定 CLI；评审通过汇报规划师，由规划师按已确认计划推进（`decisions/0002-clarified-development-scope.md`）。
4. CPFS 保存工程；运行环境使用 `$HOME/.local/share/agentrelaydock/`，沿用现有环境管理入口（`decisions/0003-local-runtime-layout.md`）。
5. 用户操作和验收网页必须在构建完成后提供服务，不按访问编译、不自动开启热更新；规则见 `constitution.md` 与 `specs/local-development.md`。

## 接续读取

- 长期规则：`constitution.md`。
- 结构与顺序：`specs/architecture.md`、`specs/roadmap.md`。
- 本地启动与运行目录：`specs/local-development.md`；凭据和本机状态不进入 Git。
- 业务规格：`specs/domains/`，只读受影响域。
- 事实、目标与建议分别标注；测试未跑、审查未做、架构未确认时不得写成已完成。
