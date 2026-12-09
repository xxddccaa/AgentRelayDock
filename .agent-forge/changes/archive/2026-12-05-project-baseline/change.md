# M0 — 独立项目基线

- 状态：暂缓，未开始功能实施；由用户指定的根目录整理任务优先，不作为已完成记录。
- 正文保留旧草稿；会话策略、角色绑定、Android 延期和 Git 文档范围以 `../../../decisions/0002-clarified-development-scope.md` 为准。
- 量级：L1 起步；涉及破坏性身份 / 数据 / 环境变化时拆分或升级 L2。
- 路线：`aforge-5-change`，通过后接续 M1，不同时启动所有闭环。

## 目标与不做范围

确认 AgentRelayDock 的独立开发和交付基线，保持项目 / Issue / 机器人协作可用。
建立实际回归证据，并确定最小项目身份调整与 Android 平台缺口。
不全局替换 `@multica/*`，不删除已有平台，不移除历史远端，不推送旧 fork，不在本闭环实现完整新流程。

## 已知现状

- `main` 已跟踪 `agentrelaydock/main`；保留 `fork` 与 `upstream` 作为历史参考。
- 根清单仍用 Multica 内部名称；品牌、默认环境、CI 与发布配置需要逐项盘点，不盲改。
- 现有 mobile 基于 Expo / React Native，原生入口偏 iOS；Android 配置与原生验证待补。
- 已有会话 / 目录续跑和热进程池；M0 不据此宣称 M1 完成。
- 本初始化只修改工程规格与 Agent 入口，没有启动后台服务、真实 Agent 或执行迁移。

## 行为变化与边界

- 本闭环计划明确独立项目的身份与默认连接范围；涉及用户可见名称或入口时同步已有公开文档和语言版本。
- 原 API 字段、包依赖、Issue / Run 语义保持；需要兼容变更时另行给出迁移和回滚方案。
- 自托管验证必须使用 `make up` / `make status` 与托管环境脚本，不复制其他 checkout 的 `.env` 或手建数据库。
- 默认配置不得误用原产品生产环境；无法在本地验证的外部服务列出缺口，不伪造通过。
- 真实 Agent 验证需要额外明确授权；默认测试仅使用假可执行文件，不查找用户 CLI 或账号。

## 顺序任务

- [ ] 核对 AgentRelayDock 远端与交付约束；盘点 CI / 发布引用，不主动删远端或推送。
- [ ] `rg` 盘点产品名、安装入口、连接目标和原产品专有依赖，形成最小改动范围；检查现有 docs 的旧行为。
- [ ] 确认本地工具、环境配置与可运行组件，记录阻塞；不访问真实 Agent 账号。
- [ ] 用仓库托管环境启动最小服务并核验身份；保留数据，不运行 `make destroy`。
- [ ] 核验项目、Issue、@机器人触发和 Run 状态的现有测试；缺口补在对应实现旁边。
- [ ] 完成已确认的最小独立身份 / 环境修正；不扩展到 M1–M4。
- [ ] 盘点 Android 平台专用调用、应用身份、构建和所需 SDK；记录 M4 前置任务。
- [ ] 运行最窄检查，按实际变更扩大到 frontend / Go / scripts；mobile 单独检查。
- [ ] Codex 审查实际 diff 与证据；Claude 按意见修改并复验，审查未执行时不标通过。
- [ ] 通过后报告 agy，更新受影响规格与 STATE，将此工作单归档；获准后进入 M1。

## 验证入口

| 范围 | 仓库命令 / 证据 |
| --- | --- |
| Web / 桌面共享前端 | `pnpm typecheck`、`pnpm lint`、`pnpm test` |
| Go | `make test`；优先受影响包的默认假 Agent 回归 |
| `.github/` 或 `scripts/` | `pnpm test:scripts`，改动 shell 时另跑对应 shell 测试 |
| Mobile | `pnpm --filter @multica/mobile typecheck` / `lint` / `test` |
| 整合 | 环境就绪后 `make check`，按风险选择 E2E |
| 本次初始化 | 文档引用、行数约束、`git diff --check`；不以此代替上述代码基线 |

## 开发前待确认

Android 连接的后端部署方式与执行主机、最小品牌切换范围；高成本调整确认后再修改对应实现。
`.agent-forge/` 是否仅本地保留并加入 `.gitignore`，由用户选择；当前忽略规则未改。
