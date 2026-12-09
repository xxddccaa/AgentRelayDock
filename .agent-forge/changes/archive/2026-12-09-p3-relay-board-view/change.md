# 2026-12-09 P3 多任务阻塞看板与待批队列

## 1. 目标

把 P2 的单 Issue `8+2` 接力状态与 `B1/B2` 决策能力透出到工作区多任务看板、列表与头部筛选中，让人同时管理多个并行开发/评审 Issue 时：
- 一眼识别哪个 Issue 正在走第几轮接力、哪个处于 **B2 人类红线阻塞**、哪个处于 **B1 总控代决** 或 **全量测试**；
- 顶部一键筛选 **「B2 待我拍板 (N)」**，快速收拢所有卡在红线的任务；
- 一键打开 **「接力与总控决策总览」抽屉/面板**，支持在看板页直接完成 **B2 红线审批恢复** 或审计/覆盖 **Lead B1 决策**，点击任务标题可直接跳往 Issue 详情工作台。

## 2. 架构与数据结构（不新增表 / 不改 IssueResponse 基础字段）

沿用工作区摘要查询与客户端派生集合模式（参考 `pullRequests`、`runningIssueIds` 架构，不污染 `IssueResponse`、不破坏 `TestIssueToMap_KeysMatchIssueResponse`）：

1. **后端新增工作区级聚合接口**：
   - `GET /api/workspaces/{workspaceId}/relays`（挂载于 workspace 鉴权组下，沿用私有项目可见性过滤，不泄漏非成员私有项目关联 Issue 的接力信息）。
   - 返回 `{ relays: WorkspaceRelaySummary[] }`：
     - `relay_run_id`, `issue_id`, `issue_identifier`, `issue_title`, `stage`, `round`, `max_total_rounds`, `coder_agent_id`, `reviewer_agent_id`, `lead_agent_id`, `force_fresh_session`, `blocked_reason`, `last_summary`, `pending_b2_count`, `pending_b2_decision`（最新待审批 B2，可为 null）, `b1_decisions`（当前 Run 关联的 B1 决策列表，用于 Lead 总览与一键 Override）, `updated_at`。
   - 同步复用 P2 已有的 `issue_relay:updated` WebSocket 事件，前端收到事件后同时刷新 `workspaceRelays(wsId)` 与 `issueKeys.relay(issue_id)`。

2. **前端 `@multica/core`**：
   - 新增 `WorkspaceRelaySummary`、`WorkspaceRelaysResponse` 类型与 Zod schema（`parseWithFallback`）。
   - `api.listWorkspaceRelays(workspaceId)`、`issueKeys.workspaceRelays(wsId)` 与 `workspaceRelaysOptions(wsId)`。
   - `view-store.ts` / `surface-view-store.ts` 增加 `b2BlockedFilter: boolean`、`toggleB2BlockedFilter()`、`setB2BlockedFilter()`；清空筛选时同步复位 `b2BlockedFilter`。

3. **前端 `@multica/views`**：
   - **`IssueRelayBadge`**（`packages/views/issues/components/issue-relay-badge.tsx`）：在 `BoardCardContent` 与 `ListRowContent` 上展示紧凑的接力角标（如 `B2 · R<k>/10` 红线高亮、`B1 Lead · R<k>/10`、`8+2 · R<k>/10`、`Full test`、`Approved`）。
   - **`IssuesHeader` 头部捷径**：
     - 当存在 `b2_blocked` 任务或开启筛选时，在头部渲染 **`B2 待审批 (N)`**（`B2 Decisions (N)`）一键筛选按钮（`data-testid="relay-b2-filter-btn"`）；并写入 `filter.ts`（`relayBlockedIssueIds` 集合匹配）。
     - 当工作区存在任意接力任务时，渲染 **`接力总览` / `Relay Overview`** 按钮（`data-testid="relay-overview-btn"`），打开 `RelayOverviewDialog` / `Sheet` 面板。
   - **`RelayOverviewPanel`**：包含「待我决策 (B2)」队列（支持直接选 Option A/B/自定义指令并点 Approve & Resume）、「Lead 决策审计 (B1)」（展示理由与人类 Override 状态，可点击跳至对应 Issue）及「全部进行中 8+2 任务」。
   - 更新全部 9 套 locale `issues.json`。

## 3. 验收标准

- Go 定向测试：`GET /api/workspaces/{workspaceId}/relays` 返回正确字段，私有项目对非成员隐藏，`TestPrivateProjectRoutes` 通过。
- 前端单测：`client.test.ts`、`surface-view-store` / `filter.test.ts`、`board-card` / `list-row` / `relay-overview` 单测与 9 语言 locale 一致性通过。
- 全量门禁 + 生产重建 + Playwright E2E（`e2e/issue-relay-board.spec.ts`）：验证多任务 Board/List 上的接力角标、B2 待批一键筛选、总览抽屉审批与 Lead B1 汇总全链路通过。
