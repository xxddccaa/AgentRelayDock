# AgentRelayDock 当前状态

- 当前阶段：**P1 已合入并完成真机 E2E 验收（`6da1ac333`）**；正在推进 **P2：8+2 跨 AI 接力与 B1/B2 门禁**。
- 目标：独立公开项目，保留任务（Issue）、项目和机器人协作；分 P1（去黑盒与人工插入）→ P2（8+2 跨 AI 接力与 B1/B2 门禁）→ P3（多任务阻塞看板）推进。
- 基线：本地 `main`（`6da1ac333`，含 `feat/p1-transparent-workbench`）；P2 开发分支 `feat/p2-relay-b1-b2-gate`。
- 项目远端：`agentrelaydock`；`main` 跟踪其 `main`，未获授权不推送远端。`fork` / `upstream` 仅作历史参考。
- 架构状态：**【已确认】**（2026-12-09，`decisions/0004-transparent-workbench-and-8-2-relay.md`）：原地升级 Issue 透明工作台、复用 `task_supplement` / `RerunTaskByUser` / `issueworkflow`、服务端 8+2 状态机与 B1 总控代决 / B2 人类红线。
- 研发执行流：`claude-sonnet-5-5` 编码 + `xdcode (<model-provider> / gpt-6.1-sol xhigh)` 评审，走 8+2 闭环；日常只跑相关定向测试，拿到 `APPROVE` 后跑全量并重建生产 Web 验收。
- Android 状态：延期；以后提供与 Multica 网页相同的操作能力，不额外扩展命令审批系统。
- 执行状态：Daemon 可运行假 Claude 和复用 Codex 协议的 xdcode。P1 透明工作台已支持实时 `session_id`、`session_mode`（`task_context_receipt` 真相）、`relative_work_dir`、`Steer` 实时插话与 `Continue` / `Fresh session` 重跑，且对 `restricted` 私有项目隐藏敏感执行细节。
- 流程状态：已有工作流和 @机器人入口；P2 正在补充持久化 `issue_relay_run` / `issue_relay_decision`（8+2 状态机、Round 9 清场重审、B1 总控代决与 B2 人类红线）。
- 验证状态：P1 已通过 `pnpm typecheck`（13 包）、`@multica/core`/`@multica/views`/`@multica/web` Lint、前端全量单测（含 `@multica/views` 780 文件 / 10,140 用例）、顺序 Go 测试（`runtime-go-tests.sh` 全绿）及生产重建后 Playwright `e2e/issue-relay-workbench.spec.ts` 等 4 条用例；未推送远端。
- 配置状态：工具、依赖与索引、缓存、凭据及数据库外置。API（`:18429`）和生产 Web（`:13349`）在本地提供服务。
- Git 状态：用户已确认 `.agent-forge/` 随项目进入 Git，不加入忽略规则；按阶段本地提交，未获同意不推送远端。

## 当前任务

- P2 8+2 跨 AI 接力与 B1/B2 门禁：`changes/active/2026-12-09-p2-relay-and-b1-b2-gate/change.md`。
- 已完成归档：`changes/archive/2026-12-09-p1-transparent-workbench/change.md`。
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
