# P1 — Issue 透明接力工作台与人工实时插入

- 状态：进行中；路线：`aforge-5-change`（L1 闭环，隶属已确认的 `0004` 架构决策），开发分支 `feat/p1-transparent-workbench`。
- 开发执行流：`claude-sonnet-5-5` 编码 + `xdcode (<provider> / <reviewer-model> xhigh)` 评审，走 8+2 闭环；日常仅跑相关定向测试，拿到 `APPROVE` 后再跑全量测试并重建本地生产服务做 Playwright 验收。

## 改动目标与边界

1. **后端 (`server/`) — 补齐 `AgentTaskResponse` 透明连续性字段（不新增迁移表，严格向后兼容）**：
   - 在 `AgentTaskResponse` 与 `taskToResponse` 中透出脱敏/安全的连续性元数据：`session_id`（脱敏截断/完整 ID 供展示与对照）、`force_fresh_session`、`workflow_step`、`session_rollout_missing`、`retired_session_id`；保留原有 `restricted` 私有项目裁剪，私有受限 Run 不泄露工作目录、分支、会话和步骤细节。
   - 若 `task.Result` 或任务上下文带有 `git_diff_summary`（可选 JSON 结构：`files_changed`、`head_sha`、`base_sha`），安全透出并在 Schema 中做容错解析。
   - 验证 `RerunTaskByUser`（`POST /api/tasks/{taskId}/rerun` 支持 `{ fresh: true|false }`）与 `CreateTaskSupplement`（`POST /api/issues/{id}/tasks/{taskId}/supplements`）权限、归属与错误码边界。
2. **前端共享层 (`packages/core/` & `packages/views/`) — 原地升级 Issue 透明接力工作台**：
   - `packages/core/api/schemas.ts` & `packages/core/types/agent.ts`：`AgentTaskSchema` 增加新可选字段（`.optional().catch(undefined)`），并补齐 API client 的 `rerunTask(taskId, { fresh })`（或透传 `fresh` 参数）。
   - `packages/views/issues/components/` 新增 `IssueRelayWorkbench`（挂载在 Issue 详情顶部，位于描述下方、`Virtuoso` 时间线之上，不遮挡头部的 `IssueAgentHeaderChip`）：
     - 展示当前活跃或最近一次 Run 的：执行 Agent/状态、工作目录（优先 `relative_work_dir` / `relative_durable_work_dir`，严禁在 UI/tooltip 暴露隐私前缀之外的未脱敏宿主机路径）、Git 分支（`branch_name`）、Session 连续性标签（`续用会话` / `全新会话` / `回滚缺失提示` + 短 Session ID 复制）以及工作流阶段（`workflow_step`）。
     - **人工实时插入控件**：
       - Run 运行中且 `can_supplement` 为真时，提供内联 **运行中插话输入框**（调用 `CreateTaskSupplement` 直接将评论注入当前执行回合，展示投递状态 `pending/delivered/failed` 与重试入口）；
       - Run 运行中提供 **立即停止**按钮（复用确认弹窗与 `CancelTaskByUser`）；
       - 任意非活跃历史/失败/完成 Run 提供一键 **续用原会话重跑 (`fresh: false`)** 与 **新开干净会话重跑 (`fresh: true`)** 按钮，以及 **查看完整日志** 快捷入口。
   - `packages/views/issues/components/inline-comment-run.tsx`：对当前活跃（`running`/`queued`/`dispatched`）或最新一条带步骤的 Run 支持默认展开执行流（用户也可手动折叠），减少“必须点弹窗才能看见干了什么”的黑盒感。
3. **不做范围（留待 P2 / P3）**：
   - 本期不做数据库新迁移、不做 8+2 自动编排状态机与 B1/B2 审批队列（属于 P2）、不做看板跨单阻塞列与 Mobile 改造。

## 验证任务清单

- [ ] 后端 Go 定向单测：`server/internal/handler`（`AgentTaskResponse` 字段映射、`restricted` 私有项目脱敏、`RerunTaskByUser` `fresh` 参数与 `CreateTaskSupplement` 回归）。
- [ ] 前端 Core/Views 类型检查与定向单测：`packages/core/api/schemas.test.ts`、`packages/views/issues/components/issue-relay-workbench.test.tsx`、`inline-comment-run.test.tsx`、`issue-detail.test.tsx` 相关用例。
- [ ] 经过 `claude-sonnet-5-5` ↔ `xdcode (<provider> / <reviewer-model>)` 8+2 评审拿到 `VERDICT: APPROVE`。
- [ ] 过审后运行全量前后端测试（`make test`、`pnpm typecheck`、`pnpm lint`、`pnpm test`）。
- [ ] 重新构建并重启本地生产服务（`make up C=api,web`），用 Playwright 验证 Issue 透明工作台真实渲染、运行中插话及续跑/新开重跑流程。
