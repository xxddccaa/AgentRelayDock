Status: Active

# 0004 — 透明接力工作台、人工实时插入与 8+2 分级门禁架构

## 当时的场景前提

AgentRelayDock 已完成本地环境、极简登录、内置 `xdcode` 运行时、管理 MCP 与模型费率的基础能力，但仍存在两类产品黑盒：
1. Issue 详情页默认折叠执行过程，未平铺当前工作目录、分支、会话 ID（续用或新开）、实时工具调用流和变更摘要，人工无法顺畅在运行中插话或一键切换会话重跑。
2. 已有 `issueworkflow`、`squad_handoff` 与 `task_supplement` 缺少“8+2 跨 AI 研发接力闭环”与“B1 总控代决 / B2 人类红线挂起”的服务端状态机。

用户已确认采用全 A 方案：原地升级 Issue 详情页为透明接力工作台，复用 `task_supplement` / `RerunTaskByUser` / `issueworkflow` 底座，并分 P1 → P2 → P3 逐环交付。

## 最终选了什么

1. **P1 — 原地升级 Issue 透明接力工作台（无需迁移表结构，复用 `agent_task_queue` 现有连续性字段）**：
   - 服务端 `AgentTaskResponse` 补齐只读/脱敏后的运行连续性字段（`session_id`、`force_fresh_session`、`workflow_step`、`session_rollout_missing`、`retired_session_id`、`git_diff_summary`），严格遵守私有项目裁剪与 `tool_details_visibility` 权限门禁。
   - Web/Desktop 共享 UI（`packages/views/issues/`）在 Issue 详情顶部增加常驻 **Execution Workbench Bar（接力透明工作台条）**：直接展示当前/最近 Run 状态、Agent/Runtime、脱敏工作目录、Git 分支与 Session 连续性（续用/新开），提供 **运行中直接插话（`task_supplement`）**、**停止**、**按原会话续跑（`fresh=false`）**、**新开干净会话重跑（`fresh=true`）**、**打开完整 Transcript** 操作；且活跃/最近 Run 默认展开实时步骤流。
2. **P2 — 8+2 跨 AI 接力状态机与 B1/B2 分级门禁**：
   - 在现有 `issueworkflow` / `dispatch` 之上新增权威接力状态与轮次记录（`issue_relay_run` / `issue_relay_decision` 或等价非外键表，遵循并发索引规则）：编码 Agent 完成 → 自动交接评审 Agent；前 8 轮续用评审会话增量审查，第 9 轮强制 `force_fresh_session=true` 全量干净重审，第 10 轮最终复审，超过 10 轮转 `B2` 人工红线挂起。
   - 评审结构化结论区分 `A`（确定缺陷，回原编码 Agent）、`B1`（模块内工程取舍，自动交已绑定总控/规划 Agent 对照规格代决并记录理由，人类可随时推翻）、`B2`（改表 DDL、破坏公共/跨仓契约、动他人模块、产品二义性、预算耗尽，强制挂起 Issue 并在界面与 Inbox 推送一键拍板卡片）、`D`（非阻塞建议，默认跳过）。
   - 评审期只跑相关定向测试；拿到 `APPROVE` 后进入全量测试验证阶段，失败修复并提交后自动回流 8+2 复审直至全绿。
3. **P3 — 多任务并行与总控看板视图**：
   - 看板与列表直接标出每张单的接力状态（编码中 / 评审 R<k>/10 / B1 自动裁决 / B2 等人拍板 / 全量验证），提供“待我拍板（B2）”与总控决策透明抽屉。

## 排除了哪些备选方案以及为什么不选

- **另建平行全屏驾驶舱页面**：与现有 Issue 评论、指派和实时同步机制割裂，维护双倍视图状态。
- **在浏览器内嵌 Web PTY 黑框终端**：跨端重连、进程锁与移动端适配成本极高；原生结构化步骤流 + `task_supplement` 运行中插话 + 续跑/新开控制已覆盖实际干预诉求。
- **独立第二套调度器或强绑定单一 CLI（如写死 agy）**：违反现有“角色绑定 Agent、服务端为唯一状态真相”的工程原则，因此复用 `agent_task_queue`、`issueworkflow` 与 `Agent` 角色配置。

## 将来出现什么变化时需要重新评估

- 当未来必须把远端运行机上的交互式 TUI（如 zellij 窗格）直接投屏到浏览器输入时，再单独评估按需附加的 PTY 通道，不回推重写现有结构化控制面。
