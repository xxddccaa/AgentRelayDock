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

## 演进方案（P1 → P3，遵循无外键与并发索引规范）

| 阶段 | 持久化与接口设计 | 复用 / 新增判断 |
| --- | --- | --- |
| **P1（透明工作台）** | 不新增表迁移；`AgentTaskResponse` 补齐 `session_id`、`force_fresh_session`、`workflow_step`、`session_rollout_missing`、`retired_session_id` 与可选 `git_diff_summary`；复用 `POST /api/tasks/{taskId}/rerun`（`{ fresh }`）与 `task_supplement` | 零迁移复用 `agent_task_queue` 既有列 |
| **P2（8+2 接力与 B1/B2 门禁）** | 新增 `issue_relay_run`（Issue 当前接力轮次 `round` 1..10、阶段 `coding/reviewing/b1_pending/b2_blocked/full_testing/approved/failed`、编码/评审/总控 Agent 绑定、当前评审会话 ID）与 `issue_relay_decision`（每轮 `A / B1 / B2 / D` 结构化结论、`B1` 总控代决依据、`B2` 人类拍板决议及目标测试状态） | 新增非外键表 + 并发索引 + `make sqlc`，应用层事务维护一致性 |
| **P3（多任务总控看板）** | 复用 P2 表并在 Issue 列表/看板查询中投影接力状态与阻塞计数 | 只读投影，不建冗余状态源 |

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
