# AgentRelayDock 当前状态

- 当前阶段：**P2（8+2 跨 AI 接力与 B1/B2 门禁）已合入并完成真机 E2E 验收（`33ab5a201` → `main`）**；正在推进 **P3：多任务阻塞看板、B2 待批筛选与 Lead 决策总览**。
- 目标：独立公开项目，保留任务（Issue）、项目和机器人协作；分 P1（去黑盒与人工插入）→ P2（8+2 跨 AI 接力与 B1/B2 门禁）→ P3（多任务阻塞看板）推进。
- 基线：本地 `main`（含 P1 + P2）；P3 开发分支 `feat/p3-relay-board-and-lead-view`。
- 项目远端：`agentrelaydock`；`main` 跟踪其 `main`，未获授权不推送远端。`fork` / `upstream` 仅作历史参考。
- 架构状态：**【已确认】**（2026-12-09，`decisions/0004-transparent-workbench-and-8-2-relay.md`）：原地升级 Issue 透明工作台、复用 `task_supplement` / `RerunTaskByUser` / `issueworkflow`、服务端 8+2 状态机与 B1 总控代决 / B2 人类红线。
- 研发执行流：`claude` + `claude`（均走 <model-provider> `deepseek-v4.1-flash`，`high` 思考）跑 8+2 闭环；日常只跑相关定向测试，拿到 `APPROVE` 后跑全量并重建生产 Web 验收。
- Android 状态：延期；以后提供与 Multica 网页相同的操作能力，不额外扩展命令审批系统。
- 执行状态：Daemon 可运行假 Claude 和复用 Codex 协议的 xdcode。P1 透明工作台已支持实时 `session_id`、`session_mode`（`task_context_receipt` 真相）、`relative_work_dir`、`Steer` 实时插话与 `Continue` / `Fresh session` 重跑，且对 `restricted` 私有项目隐藏敏感执行细节。
- 流程状态：P2 已合入持久化的 `issue_relay_run` / `issue_relay_decision`（迁移 `785~788`）、`issuerelay` 8+2 状态机（1..8 续跑、9 清场重审、10 终审）、B1 总控代决/人类 Override、B2 人类红线与 `relay_b2_blocked` Inbox 告警、`APPROVE` 后 `full_testing` 失败回炉与 PASS 完结；P3 正在把多任务接力轮次与 B2 阻塞态透出到工作区看板、列表与待批筛选/Lead 总览。
- 验证状态：P2 已通过 `VERDICT: APPROVE`（R3）、`pnpm typecheck`（13 包）、`pnpm lint`（8 包 0 error）、`@multica/core`（293 文件 / 3,854 用例，1 skipped）、`@multica/views`（780 文件 / 10,152 用例）、顺序全量 Go（10 个测试包全绿）、生产重启（`:18429` / `:13349`）与 Playwright P1+P2 全套 5 条浏览器用例（`5 passed`，含 `e2e/issue-relay-8-2.spec.ts`）；未推送远端。
- 配置状态：工具、依赖与索引、缓存、凭据及数据库外置。API（`:18429`）和生产 Web（`:13349`）在本地提供服务。
- Git 状态：用户已确认 `.agent-forge/` 随项目进入 Git，不加入忽略规则；按阶段本地提交，未获同意不推送远端。

## 当前任务

- P3 多任务阻塞看板、待批筛选与 Lead 决策总览：`changes/active/2026-12-09-p3-relay-board-view/change.md`。
- 已完成归档：`changes/archive/2026-12-09-p1-transparent-workbench/change.md`、`changes/archive/2026-12-09-p2-relay-and-b1-b2-gate/change.md`。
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
