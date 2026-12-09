# AgentRelayDock 当前状态

- 当前阶段：架构与分期路线（`0004`）已确认，本地基线已干净提交（`67611a1f9`）；正在启动 **P1：Issue 透明接力工作台与人工实时插入**。
- 目标：独立公开项目，保留任务（Issue）、项目和机器人协作；分 P1（去黑盒与人工插入）→ P2（8+2 跨 AI 接力与 B1/B2 门禁）→ P3（多任务阻塞看板）推进。
- 基线：当前干净基线 `67611a1f9`（`main`）；P1 开发分支 `feat/p1-transparent-workbench`。
- 项目远端：`agentrelaydock`；`main` 跟踪其 `main`，未获授权不推送远端。`fork` / `upstream` 仅作历史参考。
- 架构状态：**【已确认】**（2026-12-09，`decisions/0004-transparent-workbench-and-8-2-relay.md`）：原地升级 Issue 透明工作台、复用 `task_supplement` / `RerunTaskByUser` / `issueworkflow`、服务端 8+2 状态机与 B1 总控代决 / B2 人类红线。
- 研发执行流：`claude-sonnet-5-5` 编码 + `xdcode (<model-provider> / gpt-6.1-sol xhigh)` 评审，走 8+2 闭环；日常只跑相关定向测试，拿到 `APPROVE` 后跑全量并重建生产 Web 验收。
- Android 状态：延期；以后提供与 Multica 网页相同的操作能力，不额外扩展命令审批系统。
- 执行状态：Daemon 可运行假 Claude 和复用 Codex 协议的 xdcode。已验证 Issue 指派、Run 完成和评论回传。会话切换与目录复用待验收。
- 流程状态：已有工作流和 @机器人入口。日常管理工具已接入，指定的六段研发接力和手机审批仍待实现与验收。
- 验证状态：推广入口清理通过前端类型、相关包 Lint、前端全量单测和生产浏览器检查。xdcode 通过 MCP 查项目、建 Issue、创建并绑定 Agent、启动 Run。Go 检查结果见当前工作单。
- 配置状态：工具、依赖与索引、缓存、凭据及数据库外置。API、生产 Web 和 Daemon 已启动，工作区保留已授权的 xdcode 管理 Agent。
- Git 状态：用户已确认 `.agent-forge/` 随项目进入 Git，不加入忽略规则；未提交、未推送。

## 当前任务

- P1 透明接力工作台与人工实时插入：`changes/active/2026-12-09-p1-transparent-workbench/change.md`。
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
