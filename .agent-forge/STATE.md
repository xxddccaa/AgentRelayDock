# AgentRelayDock 当前状态

- 当前阶段：**P1 → P2 → P3、8+2 自进化与 ARD-01~17 全部交付**，稳定版通过 `scripts/dock-engine.sh release` 原子运行与回滚。
- 目标：独立公开项目，保留任务（Issue）、项目与人机协作，提供透明执行工作台、8+2 跨模型接力、管理 AI 编排、隔离沙箱自开发与标准化 MR/PR 交付导出。
- 基线：`main` 已含 `ARD-01~17`、全局技能 `.agents/skills/dock-relay` 与 `.agents/skills/mr-delivery`（`Why / What & How / Impact / Verification` 四段式 MR 规范与双阶段发布交接），并支持 Web 看板与 `dock-bridge.mjs release-notes --format changelog|pr|mr` 导出。
- 项目远端：`origin`（AgentRelayDock 公开仓库）；`main` 仅在用户明确授权时推送，历史 fork 与上游 Multica 仅作参考。
- 架构状态：**【已确认并落地】**（`decisions/0004-transparent-workbench-and-8-2-relay.md`）：Issue 透明工作台、服务端 8+2 状态机（含 `queued_dependency` 依赖队列、第 9 轮 `force_fresh_session` 清场重审、`multica-relay` MCP/CLI 结构化提交、`B1` 队长仲裁、`B2` 人类红线）、交付卡签收、工作区总览与按项目归因计费。
- 研发执行流：角色与 Runtime 解耦，当前默认高性价比异构配比——
  - 编码角色：`xdcode` Runtime + 快速高性价比编码模型；
  - 规划 / 评审 / 队长 / 管理 AI：高推理模型（可按项目绑定 `daemon_id` 跨多机路由）。
  日常返工仅跑定向测试，获 `VERDICT: APPROVE` 后跑全量验收、本地提交并上报交付卡（严禁接力内自动 `git push`）。
- 自开发闭环：修改 AgentRelayDock 自身必须经 `dock-engine.sh sandbox create/up/test/merge/destroy` 隔离沙箱验收后再走 `release build/promote`，严禁把主仓库直接绑定进自开发项目。
- 核心加固（ARD-01~17）：CPFS/Worktree 原子改名卸载、依赖队列释放、夜间安全锁、429 智能退避、任务用量自动套用 `model_pricing`、改单价秒级刷账、实时 WS 缓存失效、项目维度用量/晨报、已关闭（`done`/`cancelled`）接力的 B2/队列过滤，以及标准 MR 描述导出。
- Android 状态：延期；未来复用同一 Web 语义，不另起通用命令审批系统。
- 配置状态：工具链、沙箱 worktree、发布包、缓存、日志、数据库与凭据全部外置至 `$HOME/.local/share/agentrelaydock/`，不进入 Git。

## 当前任务

- 看板清零待命：无活跃阻塞单与未决 B2；`changes/active/` 已全部归档至 `changes/archive/`。

## 有效关键决策

1. 以 Multica 为源码基础独立公开演进，保留来源声明与包边界（`decisions/0002-clarified-development-scope.md`，替代 `0001`）。
2. 同一 Issue 默认续用原 Agent 与工作目录，由用户决定续会话或新开；原生常驻优先，zellij 后续评估。
3. 角色绑定 Agent，不绑定固定 CLI；评审通过后按计划推进并保留可追溯证据（`decisions/0002`）。
4. 运行环境、沙箱与发布包统一外置 `$HOME/.local/share/agentrelaydock/`（`decisions/0003-local-runtime-layout.md`）。
5. 用户操作与验收网页必须先完成生产构建再提供服务，不按访问编译或自动退回热更新（`constitution.md`、`specs/local-development.md`）。

## 接续读取

- 长期规则：`constitution.md`；跨模型调度与 MR 交付：`.agents/skills/dock-relay/SKILL.md`、`.agents/skills/mr-delivery/SKILL.md`。
- 结构与顺序：`specs/architecture.md`、`specs/roadmap.md`、`specs/local-development.md`。
- 业务规格：`specs/domains/`（按受影响域按需读取）；白盒手册：`docs/agent-relay-dock/`。
- 事实、目标与建议分别标注；未跑测试或未获授权不得写成已完成。
