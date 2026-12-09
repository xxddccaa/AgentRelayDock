# 系统架构与目录职责

## 状态与目标

这是现有源码的结构快照及新增能力的边界约束，不是已批准的完整实施方案。
AgentRelayDock 独立保留 Multica 的任务、项目、工作区与机器人协作，逐项增加可选会话续用、原生常驻执行和带评审门禁的接力；Android 延期。
版本以仓库清单和锁文件为准；本次不升级技术栈、不搬迁源码、不全局替换 `@multica/*`。

## 现有系统

```text
Web（Next.js） / Desktop（Electron） / Mobile（Expo、React Native）
                         ↓ API / WebSocket
                Go 服务（Chi、sqlc） → PostgreSQL
                         ↓ 调度 / 任务领取 / 运行回报
                     Daemon → Agent 提供方适配器
                               agy / Claude / Codex 等
```

- Web / 桌面复用 core 的无界面业务逻辑和 views 的业务组件；移动端独立拥有客户端运行逻辑。
- 任务领取已有 `prior_session_id` / `prior_work_dir`；续跑上下文从已有 Run 记录查询。
- `server/pkg/agent/warm_pool.go` 已提供 Claude / Codex 会话热进程池（保留空闲进程供下一轮复用）。
- 热进程池有空闲超时、容量和适用范围；自定义运行命令与一次性本地 worktree 不走该池，不能视为无限期持久终端。
- `server/internal/daemon/daemon.go` 的旧目录复用校验包含工作区、Issue 和 Agent 身份；现有边界不直接证明跨机器人共享目录已成立。
- 已有 Issue 工作流、@触发和 squad（机器人团队）能力；是否能直接承载目标六段流程，需要用测试核验。
- `apps/mobile/` 已有项目、任务和机器人相关代码；`apps/mobile/app.config.ts` 没有显式 Android 身份配置，不能宣称已有可发布 Android App。

## 目录职责表

| 位置 | 当前职责 | 本项目新增能力的落点约束 |
| --- | --- | --- |
| `server/internal/handler/` | API、认证后的业务入口、Run 领取与回报 | 机器人管理、流程控制和审批入口，复用现有权限校验 |
| `server/internal/issueworkflow/` | Issue 工作流定义和业务规则 | 先核验复用能力；阶段、评审门禁不能散落到多个 handler |
| `server/internal/dispatch/`、`server/internal/scheduler/` | 调度和队列推进 | @接力与后续 Run 调度，防止重复执行 |
| `server/internal/daemon/` | 执行生命周期与环境准备 | 原会话和目录续用、持久执行资源管理、恢复回报 |
| `server/internal/daemon/execenv/` | 执行环境、目录与资源归属 | 稳定 Issue 代码目录的所有权与生命周期 |
| `server/pkg/agent/` | 各提供方运行、恢复、输出解析 | agy / Claude / Codex 适配；终端实现不进入业务 handler |
| `server/pkg/protocol/` | 服务端与 Daemon 协议 | 如需扩展，显式携带连续性、审批或交接信息 |
| `server/pkg/db/queries/`、`server/pkg/db/generated/`、`server/migrations/` | SQL、sqlc 产物、迁移 | 先复用现有数据；新增模型确认后再迁移 |
| `packages/core/` | Web / 桌面 API、Query、共享客户端状态 | 流程、评审和管理机器人数据逻辑；不导入 UI / 框架 API |
| `packages/views/` | Web / 桌面共享业务 UI | 运行进度、评审、审批和机器人配置；不定义 store |
| `packages/ui/` | 原语、图标与样式 token | 无业务逻辑的复用组件 |
| `apps/web/`、`apps/desktop/` | 各平台入口、路由与配置 | 同一共享能力在两个平台接入，不各写一套业务规则 |
| `apps/mobile/` | 独立移动客户端及构建发布 | 扩展已有 App 支持 Android 与流程操作，不新建平行 App |
| `apps/collab/` | 已有实时文档协作服务 | 保持原职责，不用作新的 Agent 编排服务 |
| `apps/docs/` | 已有公开产品文档站 | 新行为上线时同步相关页与语言版本，不放内部计划 |
| `docs/cli/`、`docs/self-hosting/`、`docs/product/`、`docs/readme/` | 已有 CLI、自托管、产品方向与多语言 README | 根 README 作为入口；维护迁移后的相对链接，不放研发规划 |
| `e2e/`、`e2e/perf/` | 端到端用例、局部与性能 Playwright 配置 | 默认配置留根目录；变体配置的 `testDir` 相对各自目录 |
| `scripts/`、`.github/`、`deploy/`、`docker/` | 工具、CI 与部署 | 独立项目验证和发布，避免依赖旧 fork 或原产品私有环境 |
| `.agent-forge/` | 项目状态、规格、决策与在途工作单 | 所有长期工程规划按域归档，不另建杂项文档树 |

根目录保留工具链默认发现入口、Compose 启动入口及贡献、安全和许可证文件；Web / collab Dockerfile 变体放 `docker/`，构建上下文仍为仓库根目录。

## 新能力边界（已确认架构：`decisions/0004-transparent-workbench-and-8-2-relay.md`）

已确认：后端与执行机器分开；Agent 是可复用身份与配置，Runtime 是执行目标，角色通过小队与工作流绑定，不由 CLI 名称决定；Issue 详情页原地升级为透明接力工作台，采用服务端 8+2 接力状态机与 B1 总控代决 / B2 人类红线挂起。
用户选择继续指定会话或新开；原生常驻先做，zellij 窗格绑定 / 监测 / 定制仅列后续评估，不预先修改 zellij。

1. 工作流与 8+2 接力真相由服务端保存；机器人评论是可见入口与交接记录，不是唯一状态源。
2. 管理与总控机器人通过有权限的业务接口创建、配置、代决 `B1` 与调度机器人；命中 `B2` 红线时必须挂起等待人类明确拍板，不能仅凭提示词越权推进。
3. 一个 Issue 的续跑保留稳定代码目录；会话按用户选择续用或新开（第 9 轮强制新开干净会话全量重审），评审读取同一待审变更。
4. Issue 详情页直接平铺当前目录、分支、会话连续性、实时工具流、8+2 阶段条及运行中插话（`task_supplement`）/ 停止 / 续跑 / 新开会话重跑入口；活跃 Run 默认展开关键步骤，减少弹窗黑盒。
5. 延期的 App 提供网页的同等操作能力，不在手机上运行开发 CLI，不额外引入逐命令审批系统。
6. 先复用现有 workflow / squad / `task_supplement` / `RerunTaskByUser` / warm pool / 权限，确认实际缺口后才新增结构；不先建第二套调度器。

## 阅读入口

- 顺序与验收：`roadmap.md`。
- 持久化事实与待定模型：`data-model.md`。
- 本地运行位置、入口和权限边界：`local-development.md`。
- 任务和项目：`domains/project-collaboration.md`。
- 连续执行：`domains/runtime-continuity.md`。
- 研发接力、评审与管理机器人：`domains/agent-orchestration.md`。
- Android 控制：`domains/android-control.md`。
