# 研发接力、评审与管理机器人

## 当前能力与边界

源码已有 Issue workflow、@触发、squad leader 与 Agent 配置 / 调度入口。
这些机制是否能直接表达以下闭环需要验证；本规格不是已安装的自动编排系统。
优先复用 `server/internal/issueworkflow/`、`server/internal/handler/comment.go`、`server/internal/dispatch/` 和现有 Agent API。

## 固定角色

| 角色 | 目标职责 | 连续性 |
| --- | --- | --- |
| 规划 | 需求拆阶段、锁定验收、接受报告并按确认计划推进 | 绑定 Agent；默认模板用 agy，也可用 Codex 等运行时 |
| 编码 | 实现、测试、根据评审意见修改 | 绑定 Agent；默认模板用 Claude，保留 Issue 目录 |
| 评审 | 核验变更与测试，给出待修改或通过 | 绑定 Agent；默认模板用 Codex，读取同一待审变更 |
| 管理 | 自然语言需求转管理操作、创建配置 Agent、调度协作 | 用户绑定普通 Agent；可与规划角色共用或分开 |
| 用户审批人 | 审批需人工决定的操作并控制阶段推进权限 | 使用已有工作区身份和权限 |

## 阶段与门禁（目标，不是现有枚举）

```text
规划 Agent → 编码 Agent → 评审 Agent
                          ├─ 待修改 → 原编码 Agent 修改 → 原评审 Agent 再评审
                          └─ 通过 → 汇报规划 Agent → 按确认计划进入下一阶段
```

- 用户通过 @入口或管理机器人发起；目标仍是原 Issue 与已绑定的原角色 Agent。
- 已绑定编码 Agent 成功完成当前编码 / 修改 Run 后，系统自动 @原评审 Agent；评论可见且关联对应待审变更。
- Run 完成与评审通过不是一回事；只有对应评审结论通过且必要检查成立才能汇报通过。
- 评审 Agent 给出待修改时携带具体意见，交回原编码 Agent，不重新创建 Agent 或丢掉会话。
- 对待审内容继续修改时旧通过结论失效；同一交接重放不能重复启动有效下一阶段。
- 规划师收到通过报告后按已确认计划决定并启动下一阶段，不要求每阶段人工确认；异常或需新决策时停下。
- 失败、取消、等待审批或恢复失效都显示为实际状态，不执行“成功后”的自动交接。
- 自动接力止于明确的阶段或轮次边界；重试上限、暂停与人工接管规则在实现前确认，不能无限互相 @。

## 日常管理工具

工作区 owner/admin 可通过 `multica management grant <agent-id>` 授权已存在的 Agent，通过 `multica management revoke <agent-id>` 撤销。管理 Run 使用工作区绑定的 Run Token，按 Run 有效角色和现有业务权限访问项目、任务和 Agent。日常操作在授权范围内直接执行。

工具允许查项目、建单、查单、指派、发评论、查 Agent、建 Agent、改 Agent、小队角色绑定、启动 Run、查状态和取消 Run，以及 8+2 接力的列出、读取、启动、暂停与恢复（`relay_list`、`relay_get`、`relay_start`、`relay_pause`、`relay_resume`）。已发布的工具名单只覆盖这些操作。工作流评审结论和需要人处理的审批继续由各自的业务入口处理；`relay_decision_resolve` 不在管理工具内，B2 人类红线审批与人类 B1 override 只能由人完成。

Daemon 给支持该配置的提供方挂载 `multica-management` MCP。提供方也可使用本项目 CLI 的 `management list` 和 `management call`。这两个入口共享服务端权限和业务规则。

## 管理机器人目标

1. 用户自然语言说明需要的机器人和任务；管理机器人核对角色、提供方、运行位置、权限与必要配置。
2. 通过真实业务接口创建或配置持久 Agent，报告实际 ID 和结果，而不是只回复“已创建”。
3. 复用已有角色 Agent；只有首次需要或用户明确要求时创建新机器人，不每个 Run 都创建。
4. 维护协作绑定，调度编码 / 评审 / 修订，查看阻塞与失败，并提供暂停、继续和人工接管入口。
5. 具有既定审批规则的操作沿用对应的人类审批入口。管理工具的自动执行范围由已发布的工具名单限定。
6. 管理机器人不能代已绑定评审 Agent 宣布评审通过，不能用自评或修改门禁规避意见。
7. 同一套管理操作可从手机执行；业务权限和审批结果由服务端校验。

## 验收

- @绑定编码 Agent 发起编码；完成后自动 @绑定评审 Agent，能看到交接和待审对象。
- 评审指出问题 → 原编码 Agent 修改 → 原评审 Agent 通过 → 原规划 Agent 收到报告；默认模板用 Claude / Codex / agy，替换角色绑定仍适用相同门禁。
- 重放同一完成事件，不重复产生有效的评审或下一阶段 Run。
- 自然语言创建 / 配置 / 调度机器人有真实服务端结果和权限验证；不能仅检验回复文字。
- 手机可查看完整评审意见，处理审批并继续推进同一 Issue。
- 流程与回归检查覆盖真实 mutation / API 边界；默认不执行用户安装的真实 Agent CLI。

## 8+2 接力与 B1/B2 门禁（P2 实现方案）

- Issue 级持久状态机 `issue_relay_run` 跟踪：编码（`coding`）↔ 评审（`reviewing`，1..8 轮优先复用评审会话；第 9 轮强制 `force_fresh_session=true` 全量 Diff 清场重审；第 10 轮终审；超出 10 轮仍未过则转 `b2_blocked`）。
- 评审结论分级：
  - `A`（可直接修改）：自动携带修改说明回派原编码 Agent，轮次 +1（进入下一轮评审上下文）。
  - `B1`（模块内工程取舍，如测试替身、内部命名、拆小 helper）：若已配置 `lead_agent_id`，进入 `b1_pending` 并唤醒 Lead Agent 对照 `.agent-forge` 规格代决后写回 `issue_relay_decision` 并继续编码；未配置 `lead_agent_id` 时安全退化为 `b2_blocked`。人类可在时间线一键 `Override` 覆盖任何 `B1` 决定。
  - `B2`（人类红线：改 DDL/迁移、改公开 API/跨模块契约、跨仓/外部不可逆操作、产品需求歧义、10 轮或全量测试耗尽）：立即暂停接力（`b2_blocked`），投递 `relay_b2_blocked` Inbox 通知并广播 `issue_relay:updated`，在 Issue 工作台展示 Option A / Option B / Custom 审批卡，经人类审批后再继续派发。
  - `APPROVE` 后门禁：先进入 `full_testing` 阶段派发编码（或验证）执行全量测试与构建检查；全量 `PASS` 才落入 `approved`；`FAIL` 且发生代码改动则返回 `8+2` 闭环重审（若已无剩余轮次则 `b2_blocked`）。
- 防重放与并发安全：通过 `issue_relay_run.revision` CAS 更新 + 任务终态事件幂等去重（`last_processed_task_id`），同一完成事件重放不会重复派发。

## 设计前需确认

角色与运行时分离、规划师按计划推进和日常管理授权范围已确认。后续研发接力的暂停、终止与返工轮次上限仍需具体设计。
优先复用 `squad_member.role`、小队 leader、工作流 handler 和现有自然语言配置草稿，不另建与 Runtime 混用的角色体系。
