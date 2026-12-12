# 03 — 系统架构、核心名词与流转机制

> 只有看清系统里每一个齿轮怎么咬合，使用起来才不会有“点下去怕搞坏什么”的恐惧感。这一篇把 **核心名词定义、前后端与本地 Daemon 的三层架构、8+2 完整状态机，以及防错/并发保护边界** 一次讲透。

---

## 一、核心名词词典（用工程大白话区分容易混淆的概念）

| 名词 | 它到底是什么（对应真实对象） | 最容易搞混的点（不可混淆！） |
| --- | --- | --- |
| **Workspace（工作区）** | 租户隔离边界。包含成员、项目、Issue、Agent、Runtime、Relay 状态。 | 同一账号可加入多个工作区，所有 API 查询与 WebSocket 广播均按 `workspace_id` 隔离 |
| **Issue（任务单）** | 最小协作单元，对应表 `issue`。拥有标题、描述、状态（`todo`/`in_progress`/`in_review`/`blocked`/`done`/`cancelled` 或自定义状态）、负责人、评论时间线与可置顶结论。 | **Issue 状态 ≠ Run 状态 ≠ Relay 阶段**！例如一个 Issue 一直处于 `in_progress`，下面可能先后跑过 5 次 Run；而接力暂停在 `b2_blocked` 时，Issue 状态不必被迫改成其它名 |
| **Agent（持久机器人）** | 工作区里命名的固定角色实体（表 `agent`），带有长期 `instructions`、`runtime_id` 与可选 `management_enabled`。 | **不要每次任务建一个新 Agent**：Coding、Review、Lead 分别绑定持久化 Agent，跨多个 Issue 复用各自身份 |
| **Runtime（运行机）** | 某台宿主机或云环境上报上来的具体执行承载方（如本机运行着的 Claude / Codex / xdcode / Pi 提供方实例，表 `agent_runtime`）。 | Agent 是逻辑角色，Runtime 是物理算力与凭证所在宿主机；一个 Runtime 可挂多个 Agent |
| **Task Run（单次执行）** | `agent_task_queue` 中的一条具体执行记录（Queued → Dispatched → Running → Completed/Failed/Cancelled）。 | 一个 Issue 上可以串行发生很多次 Run；新 Run ID 不会推翻原有代码目录与角色绑定 |
| **Provider Session（会话记忆）** | 底层 CLI（Claude / xdcode / Codex 等）自己的多轮对话历史 ID（`session_id`）。 | **Continue vs Fresh 只切会话记忆，不毁工作目录**；Path 型 ID 在 API 出参会被脱敏成 `sess-<hash6>`，不泄露本机目录 |
| **Worktree / Local Directory** | 真正改代码的本地文件系统工作目录（表 `issue_environment` 与任务上的 `work_dir` / `relative_work_dir`）。 | 同一 Issue 的 Coding、Review、Re-work 必须看同一份待审代码现场，不会每跑一轮就新建空白仓库 |
| **Task Context Receipt** | Daemon 真正把提示词与上下文喂给底层 CLI 后写回服务端的实证回执（表 `task_context_receipt`）。 | 前端显示的 `Resumed` / `Fresh` 徽章**不是服务端猜的**，而是查这张真相表并防迟到覆盖后的结果 |
| **Task Supplement（`Steer`）** | 运行中途人类塞入当前 Active Run 的追加指令（表 `task_supplement`）。 | 仅当任务正在 `running` 且支持 supplement 能力（`task-supplement-v1`）时生效；若恰好本轮结束返回 `409`，前端保留未发草稿 |
| **Squad（小队）** | 多 Agent 组织单元，含 1 名 `Squad Leader` 与多名绑定不同角色（如 coder/reviewer/qa）的成员。 | Squad 指派先交给 Leader 做拆解/委派；而 **8+2 Relay** 则是针对单 Issue 写死的强确定性状态机闭环 |
| **8+2 Relay Run** | 附着在某张 Issue 上的研发接力实例（表 `issue_relay_run`，`revision` 乐观锁保护）。 | 一张 Issue 同时最多 1 条唯一接力记录（由并发唯一索引 `idx_issue_relay_run_issue_id` 保证） |
| **A / B1 / B2 / D 分级** | 评审输出的四类动作级别：`[A]` 直接改、`[B1]` 模块内取舍交 Lead、`[B2]` 人类红线挂起、`[D]` 跳过说明。 | 只要出现哪怕 1 个 `[B2]`，即使正文写了 `VERDICT: REVISE` 或 `APPROVE`，解析器也会强行升级为 `BLOCKED` |
| **Management Bot** | 在普通 Agent 上开启 `management_enabled=true` 后赋予的工作区管理代理能力。 | 它通过本地代理暴露的 `multica-management` MCP（或 CLI）调用 32 个管理工具操作平台（含 `relay_metrics` / `relay_list` / `relay_get` / `relay_start` / `relay_pause` / `relay_resume` / `relay_update_commands` 管理 8+2 接力），仍严格受你的权限与审批门禁限制；`relay_decision_resolve` 刻意缺失，B2 人类红线只能由人拍板 |

---

## 二、系统三层全景架构（Web / Server / Daemon 如何分工）

```mermaid
flowchart LR
    U["用户浏览器 / Desktop (React + TanStack Query + WS)"]
    API["Go API Server (:18429) — 唯一状态真相 + 权限门禁 + 8+2 状态机"]
    PG["PostgreSQL — issue / agent_task_queue / task_context_receipt / issue_relay_*"]
    DM["本机 Daemon — 轮询领单 / 目录互斥 / 注入 Brief & Prompt / MCP 代理"]
    CLI["底层 AI CLI (Claude / xdcode / Codex / Pi 等)"]

    U -->|"REST (start relay / steer / resolve B2 / override B1)"| API
    API -->|"实时广播 (issue_relay:updated / task:* / inbox:new)"| U
    API <-->|"sqlc + 无外键事务 + revision CAS"| PG
    DM <-->|"ClaimTask / ReportContextReceipt / CompleteTask / FailTask"| API
    DM -->|"写入 CLAUDE.md/AGENTS.md + BuildPrompt + multica-management MCP"| CLI
    CLI -->|"运行测试 / 读 Issue / 调 multica issue comment add 回写评论 / 返回终态文本"| DM
```

**关键设计原则（为什么这样分层）**：
1. **服务端永远是唯一状态真相**：谁该接棒、现在是第几轮、到底算不算过关，全部由 Go 服务端 `issue_relay.go` + `issuerelay/machine.go` 落库判定；前端与 AI 各自都无法“自吹自擂式跳过门禁”。
2. **Daemon 只忠实执行与如实回报**：Daemon 不决定业务流转，它只负责把指令送到本地真实仓库目录并起进程、开 MCP 桥、然后把实际发生的 `session_id`、是否真续用回执（`task_context_receipt`）、stdout 结果原样报回 `/complete` 或 `/fail`。

---

## 三、8+2 状态机完整流转图（含 B1 / B2 / 全量测试回炉）

```mermaid
stateDiagram-v2
    [*] --> coding : "Start 8+2 Relay (R1)"

    coding --> reviewing : "Coding Task Complete (R1..8: continue / R9: force_fresh_session=true / R10: final)"
    coding --> b2_blocked : "Active Task Fail (no retry child)"

    reviewing --> full_testing : "VERDICT APPROVE (and zero A/B1/B2 items)"
    reviewing --> coding : "VERDICT REVISE or A items (if round < 10: round += 1)"
    reviewing --> b1_pending : "B1 items exist and lead_agent_id set"
    reviewing --> b2_blocked : "B2 items / BLOCKED / B1 without Lead / Round >= 10 exhausted"

    b1_pending --> full_testing : "LEAD_DECISION UPDATE_FULL_TEST (env-blocked B1, round += 1)"
    b1_pending --> approved : "LEAD_DECISION APPROVE_AS_IS (env-blocked B1)"
    b1_pending --> coding : "LEAD_DECISION A or B -> resolved (if round < 10: round += 1)"
    b1_pending --> b2_blocked : "LEAD_DECISION ESCALATE_B2 or budget exhausted or task fail"

    b2_blocked --> coding : "Human Resolve (Option A/B/Custom) or Human Override B1"
    b2_blocked --> approved : "Human Accept & mark approved (accept_approved)"
    b2_blocked --> paused : "Pause"

    full_testing --> approved : "FULL_TEST PASS"
    full_testing --> coding : "FULL_TEST FAIL (if round < 10: round += 1)"
    full_testing --> reviewing : "FULL_TEST FIXED_FOR_REVIEW (if round < 10: round += 1, R9 fresh)"
    full_testing --> b1_pending : "FULL_TEST ENV_BLOCKED (when lead_agent_id set)"
    full_testing --> b2_blocked : "FULL_TEST ENV_BLOCKED (no lead) or Round >= 10 exhausted or task fail"

    paused --> coding : "Resume (restores paused_from_stage)"
    paused --> reviewing : "Resume (restores paused_from_stage)"
    approved --> [*]
```

---

## 四、底层安全护栏与并发不变量（为什么怎么点都不会乱）

1. **防重放（Replay Protection）与双锁 CAS**：
   - `Daemon` 在网络抖动时会对 `/complete` 或 `/fail` 做自动重试。服务端只在 `CompleteTaskWithTransition` / `FailTaskWithTransition` 返回 `transitioned == true` 时才触发接力；
   - 进入状态机内部，还必须同时满足 `run.ActiveTaskID == task.ID` 与 `run.LastProcessedTaskID != task.ID`，并用 `UPDATE ... WHERE id = $1 AND revision = $2` 原子换代——**哪怕同一个完成事件重放 10 次，也绝不会派发出两个下一轮任务**。
2. **解析器的 Fail-Safe 原则（永不误放行）**：
   - `ParseReviewOutput` 会**同时扫描纯文本与输出中的所有 fenced JSON 块**并合并全部条款，最严格裁决胜出（`BLOCKED > REVISE > APPROVE > UNKNOWN`）。
   - 如果一个 Review 输出前半段写了 `VERDICT: APPROVE`，后面任一文本行或第 2 个 JSON 块里夹了 `[B2]` 或 `[A]`，都会被强制降级拦截，绝不放行进 `full_testing`。
3. **无外键约束下的级联清扫契约**：
   - 遵循本仓库规范，迁移 `785` 创建 `issue_relay_run` 与 `issue_relay_decision` 时故意**不写外键与 `ON DELETE CASCADE`**，同时由 `workspace_delete.sql`、`workspace_delete_manifest_test.go` 以及 `issue.sql` 中的 `DeleteIssue` CTE 保证删工作区/删 Issue 时同事务彻底清理干净；所有 `CONCURRENTLY` 索引独立文件（`786~788`）并注册到 `server/cmd/migrate/main.go`。
4. **人类所有者保护与 `B2` 必达通知**：
   - 开启 Relay 时若 Issue 原本已指派给某个真实人类成员（`assignee_type = 'member'`），系统保持该成员的归属不变（只向 Coder 派发 Relay Task）；
   - 进入 `b2_blocked` 时，Inbox 类型 `relay_b2_blocked` 的免打扰组注册为空串（即不可被用户静默屏蔽），并精确投递给发起人、创建者与人类负责人。
5. **私有项目隔离与 `restricted` 脱敏**：
   - 工作区聚合接口 `GET /api/workspaces/{id}/relays` 通过 `h.hiddenProjects` 屏蔽非成员不可见的私有项目，且 `ListWorkspaceRelayDecisions` 只按可见 `relay_run_id` 集合查询；P1 任务视图在 `restricted: true` 时彻底省略 `session_id`、`work_dir` 与工作流信息。
