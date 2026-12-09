# 2026-12-09 P2 8+2 跨 AI 接力与 B1/B2 门禁

## 1. 目标

在 P1（Issue 透明工作台与人工实时插入）基础上，实现服务端驱动的 **8+2 跨 AI 接力状态机** 与 **B1（总控 Agent 自主代决）/ B2（人类红线阻塞审批）门禁**，以及 **APPROVE 后全量测试闭环**，让人只在 B2 重大红线时审批拍板，其余编码 ↔ 评审循环自动接力。

## 2. 数据模型（Migration `785_*` ~ `788_*`）

遵守仓库迁移规则：不加外键（`REFERENCES`）、不加 `ON DELETE CASCADE`；所有 `CREATE [UNIQUE] INDEX CONCURRENTLY` 单独成迁移文件并注册到 `server/cmd/migrate/main.go`；在 `workspace_delete.sql`、`workspace_delete_manifest_test.go` 与 `issue.sql` `DeleteIssue` 中同步清理。

1. `issue_relay_run`（`785_issue_relay.up.sql`）
   - `id uuid PRIMARY KEY`
   - `workspace_id uuid NOT NULL`
   - `issue_id uuid NOT NULL`
   - `coder_agent_id uuid NOT NULL`
   - `reviewer_agent_id uuid NOT NULL`
   - `lead_agent_id uuid`（可选：总控/规划师 Agent，为空时 B1 自动升级为 B2 人类审批）
   - `stage text NOT NULL`：`coding` | `reviewing` | `b1_pending` | `b2_blocked` | `full_testing` | `approved` | `paused` | `failed`
   - `round integer NOT NULL DEFAULT 1`（评审轮次 1..10；1..8 同会话续跑，9 清场重审，10 终审）
   - `max_context_rounds integer NOT NULL DEFAULT 8`
   - `max_total_rounds integer NOT NULL DEFAULT 10`
   - `focused_test_cmd text`（可选：1..10 轮日常仅跑的相关测试命令）
   - `full_test_cmd text`（可选：拿到 APPROVE 后的全量验收命令）
   - `active_task_id uuid`（当前正在执行编码/评审/B1决策/全量测试的任务 ID）
   - `last_processed_task_id uuid`（最近一次已被状态机消化处理的终态任务 ID，防重放）
   - `pending_handoff_note text`（下一跳派发时注入的上下文说明）
   - `last_summary text`（最近一次 A/D 或评审结论摘要，用于界面展示）
   - `blocked_reason text`（`b2_blocked` / `failed` 原因）
   - `revision integer NOT NULL DEFAULT 1`（CAS 乐观锁版本号）
   - `created_by_user_id uuid NOT NULL`
   - `created_at timestamptz NOT NULL DEFAULT now()`
   - `updated_at timestamptz NOT NULL DEFAULT now()`
2. `issue_relay_decision`（同在 `785_issue_relay.up.sql`）
   - `id uuid PRIMARY KEY`
   - `relay_run_id uuid NOT NULL`
   - `workspace_id uuid NOT NULL`
   - `issue_id uuid NOT NULL`
   - `round integer NOT NULL`
   - `category text NOT NULL`：`b1` | `b2`
   - `title text NOT NULL`
   - `context_summary text NOT NULL DEFAULT ''`
   - `options_json jsonb NOT NULL DEFAULT '[]'::jsonb`（A/B 选项与推荐标注）
   - `status text NOT NULL DEFAULT 'pending'`：`pending` | `resolved` | `overridden`
   - `decision_source text`：`lead_agent` | `human`
   - `chosen_option text`
   - `resolution_note text`
   - `resolved_by_actor_type text`：`agent` | `member`
   - `resolved_by_actor_id uuid`
   - `created_at timestamptz NOT NULL DEFAULT now()`
   - `resolved_at timestamptz`
3. 独立并发索引文件：
   - `786_issue_relay_run_issue_unique_idx.up.sql`：`CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS idx_issue_relay_run_issue_id ON issue_relay_run (issue_id);`
   - `787_issue_relay_run_ws_stage_idx.up.sql`：`CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_issue_relay_run_ws_stage ON issue_relay_run (workspace_id, stage);`
   - `788_issue_relay_decision_run_idx.up.sql`：`CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_issue_relay_decision_run_created ON issue_relay_decision (relay_run_id, created_at DESC);`

## 3. 确定性协议解析与 8+2 状态机（`server/internal/issuerelay/`）

输出解析支持标准文本标记或 JSON 块，严格只按结构化标记转移状态：
- **评审结论格式（Review Output）**：
  - `VERDICT: APPROVE` / `VERDICT: REVISE` / `VERDICT: BLOCKED`
  - 分类列表（可多项）：`[A]`（直接改）、`[B1]`（模块内工程取舍，附选项 A/B 与推荐项）、`[B2]`（人类红线：DDL/契约/跨仓/歧义，附选项 A/B 与推荐项）、`[D]`（忽略项与理由）
- **Lead B1 代决输出格式（Lead Output）**：
  - `LEAD_DECISION: <A|B|ESCALATE_B2>`
  - `RATIONALE: <依据 .agent-forge 规格的理由>`
  - 如果出现 `ESCALATE_B2`，自动升级为 `B2` 阻塞人工审批。
- **全量测试结果格式（Full Test Output）**：
  - `FULL_TEST: PASS` → 置 `stage = approved`
  - `FULL_TEST: FIXED_FOR_REVIEW` 或 `FULL_TEST: FAIL` → 若当前 `round < max_total_rounds`，携带失败摘要/修复说明回退到 8+2（`FAIL` → `coding`，`FIXED_FOR_REVIEW` → `reviewing` 且若 `round+1 == 9` 强制 `force_fresh_session = true`）；若已耗尽 10 轮 → `b2_blocked` + 创建 B2 决策单。
- **状态流转与防重放**：
  - `TaskService.CompleteTask` / `FailTask` 终态转换成功后（`transitioned == true`），仅当 `task.ID == relay.ActiveTaskID` 且 `task.ID != relay.LastProcessedTaskID` 时，用 `revision` CAS 推进。
  - 第 9 轮派发给 `reviewer_agent_id` 时设置 `force_fresh_session = true`（清理上下文，带着全量 diff 说明从头审查）；第 1..8 轮与第 10 轮设置 `force_fresh_session = false`。
  - 进入 `b2_blocked` 时，向 Issue 创建者 / 负责人 / 接力发起人投递注册的 `relay_b2_blocked` Inbox 通知（通过 `server/internal/inbox/registry.go`，前端 `packages/core/types/inbox.ts` 与 9 语言 locale 同步）并发布 `issue_relay:updated` WebSocket 事件。
  - 若 `active_task_id` 执行失败（`FailTask`），若非取消且属于可阻塞错误，将 `stage` 置为 `b2_blocked`（创建 B2 决策或记录原因）供人类检查并重启/干预，不静默丢弃。

## 4. API 与权限边界

挂载在 `/api/issues/{id}/relay*`，复用 `RequireIssueWorkspaceAccess`（成员态）及 `RequireHumanActor`（控制操作）：
- `GET /api/issues/{id}/relay`：返回 `{ run, decisions }`（当未启动过 relay 时 `run: null, decisions: []`；对 `restricted` 私有项目隐藏敏感路径）。
- `POST /api/issues/{id}/relay`：启动或重新配置 Issue 的 8+2 接力（校验 `coder_agent_id` / `reviewer_agent_id` / 可选 `lead_agent_id` 均属于当前工作区且未归档、拥有可用 runtime），初始化 `stage = coding, round = 1` 并立即派发首轮 Coding Run。
- `POST /api/issues/{id}/relay/pause`：人类暂停（`stage = paused`，记录 pause 前状态或由 resume 恢复到对应编码/评审阶段）。
- `POST /api/issues/{id}/relay/resume`：人类恢复继续执行当前/下一跳任务。
- `POST /api/issues/{id}/relay/decisions/{decisionId}/resolve`：人类拍板 B2（`option`: `A`/`B`/`custom`, `note`）或覆盖已决定的 B1（`override: true`），写入 `decision` 后立即继续派发 `coder_agent_id`（附人类决议摘要）。

## 5. 前端工作台与实时同步

- `packages/core/`：`RelayRun`、`RelayDecision` schema（`zod` + `parseWithFallback`）、`relayKeys` 查询与 mutation hooks、`use-realtime-sync.ts` 订阅 `issue_relay:updated` 刷新 Query。
- `packages/views/issues/components/issue-relay-workbench.tsx`：
  - 未启动 Relay 时在工作台顶部/操作区展示 `Start 8+2 Relay` 配置弹层（选择 Coder / Reviewer / 可选 Lead Agent、Focused / Full test 命令）。
  - 已启动 Relay 时展示：`R<round>/10 (8+2)` 徽章、阶段状态（含 Round 9 Fresh Diff Review 提示、`B1 Lead Review`、`B2 Human Redline`、`Full Testing`、`Approved`）、Pause/Resume 按钮。
  - 有待处理 `B2` 决策时，渲染高亮审批卡：展示选项 A / B / 推荐标注 + 自定义指令输入框 + `Approve & Resume` 按钮。
  - 展示透明 `B1` Lead 决定记录与理由，每条已决 B1 提供人类一键 `Override` 开关。
- Inbox 与 9 语言 Locale：注册 `relay_b2_blocked` 与 `issues.json` 文案同步更新所有 9 个 locale 文件。

## 6. 验收清单

- Go 定向与全量测试：`TestRegistryMatchesFrontendTypes`、`TestWorkspaceDeleteManifest`、`./cmd/migrate ./internal/migrations`、`./internal/issuerelay/...`、`TestIssueRelay*`。
- 前端单测：`packages/core` 与 `packages/views` 新增 Relay schema、realtime 与工作台组件测试，`pnpm typecheck` 与 `pnpm lint` 全绿。
- 真实生产重建 + Playwright E2E（`e2e/issue-relay-8-2.spec.ts`）：完整跑通 `coding -> reviewing (R1 -> R9 fresh session) -> B1 Lead 自动代决 -> 人类 B2 审批 -> APPROVE -> full_testing FAIL 回炉 -> PASS -> approved` 与 B1 Override。
