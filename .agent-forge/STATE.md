# AgentRelayDock 当前状态

- 当前阶段：自托管推广入口已清理，管理 AI 已通过 xdcode 真实模型与生产 Web 验收。
- 目标：独立公开项目，保留任务（Issue）、项目和机器人协作；增加持久执行、研发接力、管理机器人和 Android 操作。
- 基线：本次初始化起点 `ca5ccff57`；工作分支 `main`。
- 项目远端：`agentrelaydock`；`main` 跟踪其 `main`，本地默认推送已限定该远端。`fork` / `upstream` 仅作历史参考。
- 架构状态：角色与运行时分离、后端与运行机分离、原生常驻优先已确认；具体功能设计尚未确认。
- Android 状态：延期；以后提供与 Multica 网页相同的操作能力，不额外扩展命令审批系统。
- 执行状态：Daemon 可运行假 Claude 和复用 Codex 协议的 xdcode。已验证 Issue 指派、Run 完成和评论回传。会话切换与目录复用待验收。
- 流程状态：已有工作流和 @机器人入口。日常管理工具已接入，指定的六段研发接力和手机审批仍待实现与验收。
- 验证状态：推广入口清理通过前端类型、相关包 Lint、前端全量单测和生产浏览器检查。xdcode 通过 MCP 查项目、建 Issue、创建并绑定 Agent、启动 Run。Go 检查结果见当前工作单。
- 配置状态：工具、依赖与索引、缓存、凭据及数据库外置。API、生产 Web 和 Daemon 已启动，工作区保留已授权的 xdcode 管理 Agent。
- Git 状态：用户已确认 `.agent-forge/` 随项目进入 Git，不加入忽略规则；未提交、未推送。

## 当前任务

- 推广入口清理与实测见 `changes/active/2026-12-07-remove-cloud-promotion/change.md`。
- Runtime 和管理 AI 实测见 `changes/active/2026-12-07-local-runtime-management/change.md`。
- 管理 AI 设置运行时模型费率见 `changes/active/2026-12-07-runtime-model-pricing/change.md`。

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
