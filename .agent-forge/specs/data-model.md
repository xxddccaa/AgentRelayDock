# 数据模型

## 当前事实

沿用已有 PostgreSQL 和 sqlc：项目已有相关表、查询、迁移与事务边界，初始化不引入第二个数据库。
schema 来源为 `server/migrations/`，查询在 `server/pkg/db/queries/`，生成代码在 `server/pkg/db/generated/`。
本文件区分已有模型和待定概念，不是新表 DDL；初始化没有执行任何迁移。

| 现有对象 | 作用 | 相关源码入口 |
| --- | --- | --- |
| 工作区 / 成员 | 数据范围与授权 | `server/pkg/db/queries/workspace.sql` |
| 项目 / Issue | 用户需求、归属、状态与指派 | `server/pkg/db/queries/project.sql`、`server/pkg/db/queries/issue.sql` |
| Agent / Runtime | 机器人持久身份与运行目标 | `server/pkg/db/queries/agent.sql`、`server/pkg/db/queries/runtime.sql` |
| `agent_task_queue` | 一次 Run 的排队、执行、结果和连续性信息 | `server/pkg/db/queries/agent.sql` |
| 评论 | @入口、交接说明与可见反馈 | `server/pkg/db/queries/comment.sql` |
| Issue 工作流 | 状态定义、配置与推进规则 | `server/internal/handler/issue_workflow.go`、`server/internal/issueworkflow/` |
| squad | 团队协作与 leader 调度 | `server/pkg/db/queries/squad.sql` |
| 聊天会话 | 对话容器及已有续跑上下文 | `server/pkg/db/queries/chat.sql` |

Run 已有 `session_id`、`work_dir`、`durable_work_dir`、`runtime_id`、`retired_session_id` 等连续性信息。
`GetLastTaskSession` 以 Agent / Issue 查询可恢复的旧 Run，并排除部分不安全或已退役会话。
领取协议的 `prior_session_id` / `prior_work_dir` 是执行输入，不等于已实现 Issue 级共享工作目录绑定。
热进程池是 Daemon 内存资源，数据库会话记录不能证明对应进程还活着。

## 目标概念（未确定为新表）

| 概念 | 必须表达的事实 | 复用 / 新增判断 |
| --- | --- | --- |
| 角色绑定 | 规划、编码、评审、管理分别对应原 Agent，包含提供方与配置范围 | 先查 Agent、workflow、squad 的现有表达能力 |
| Issue 工作目录绑定 | 原目录、所属工作区、Issue、运行时位置与可恢复性 | 先核验现有 Run 记录能否表达稳定绑定 |
| 角色会话绑定 | 某 Issue 下原 Agent 的提供方会话及连续性状态 | 先复用已有会话查找与 pin / 回报机制 |
| 阶段执行 | 当前阶段、轮次、负责 Agent、对应 Run 与交接结果 | 先核验 workflow step 和 Run 元数据 |
| 评审结果 | 待审变更身份、评审 Run、通过 / 待修改、可操作意见及验证证据 | 不把普通完成状态当评审通过；设计后决定持久化方式 |
| 审批请求 | 提出方、动作范围、审批人、决议与执行结果 | 先盘点现有审批能力；不能复用语义不符的确认弹窗充数 |
| 调度记录 | 自然语言需求对应的创建、配置或启动操作及结果 | 复用现有权限和审计链，不仅保存机器人回复 |

## 数据约束

- 新 Run 可以生成新的运行 ID；原 Agent 和原目录不被自动替换，会话按用户明确选择续用或新开。
- Claude 与 Codex 的会话属于不同提供方；共享待审代码不等于共用提供方会话。
- 可恢复性失效必须显式记录或回报；需要换 Agent、会话或目录的动作须获得授权并保留原因。
- 自动 @接力应有对应阶段、轮次与源 Run，重复投递不能产生重复的有效推进。
- 评审通过只对对应待审变更有效；继续修改不能沿用旧的通过结论。
- 手机和 Web / 桌面读取同一服务端业务状态，客户端不得持久化第二份流程真相。
- 所有关系遵守工作区授权和范围校验；不新增外键、级联删除或级联更新。
- 索引按现有并发迁移规则创建；SQL 修改后 `make sqlc`，编号对 AgentRelayDock 主线校验。

## 设计前需确认

1. 会话选择与 Issue 稳定代码目录如何配合；新开会话不应默认换目录。
2. 机器重启、目录丢失、提供方会话损坏时的恢复与人工重建授权。
3. 评审证据采用现有 workflow / Run 字段还是新增实体；审批是否已有可复用数据合同。
4. 管理与规划角色如何复用已有小队 / 工作流绑定，以及管理操作的授权范围；不将角色写死到 agy。
