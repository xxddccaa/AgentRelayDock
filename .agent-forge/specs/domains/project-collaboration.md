# 任务、项目与基础协作

## 范围

保留 Multica 的工作区、项目、任务（Issue）、机器人、Run、评论和协作入口。

自托管 Web 根路径进入登录页或已登录的工作区。官方营销路由只在 Multica 官方域名启用。Web 和桌面面板隐藏下载、候补名单、订阅、Star 弹窗及版本推广，保留终端连接运行时的入口。
AgentRelayDock 是独立公开项目；不再向历史 fork 交付，不以“独立”为由重写底层业务。

## 当前能力与入口

- 任务和项目业务：`packages/core/issues/`、`packages/core/projects/`，共享 UI 在对应 `packages/views/` 目录。
- 机器人和运行：`packages/core/agents/`、`packages/views/agents/`，服务端从 handler / dispatch / Daemon 执行。
- 管理 AI 可用 `runtime_list` 查运行时，并用 `runtime_model_pricing_list`、`runtime_model_pricing_set` 和 `runtime_model_pricing_remove` 管理费率。`set` 按运行时与上报的确切模型 ID 保存四项美元／百万 token 费率及来源网址。运行时用量页用它估算尚未上报费用的 token。费率随运行时保存。
- 评论与 @触发：`server/internal/handler/comment.go`；工作流入口在 `server/internal/handler/issue_workflow_entry.go`。
- 移动端已有项目、任务、机器人相关页面与数据模块；行为覆盖需按操作核验，不能仅凭目录存在认定可用。
- 上述为源码盘点，不是本地运行回归结果。

## 目标行为

1. 用户在项目中创建 Issue，通过 @机器人发起任务；Run 进度、输出和结果仍附着原 Issue。
2. 自然语言管理入口创建的是持久机器人实体，不是每轮创建临时 Agent。
3. 研发接力保留原 Issue 的上下文、需求与变更对象，不靠新建 Issue 丢掉前一轮记录。
4. 手机与 Web / 桌面能查看同一进度、评审意见和审批状态；权限与业务状态一致。
5. 独立项目的安装、默认服务配置、CI 与交付目标不得误用原产品环境或旧 fork。
6. 项目身份切换保留来源声明；内部包名与 API 字段不做无理由的全局替换。

## 验收

- 可创建项目和 Issue，配置并 @既有机器人产生 Run；进度和结果可追踪。
- 同一 Issue 连续发起后续 Run，不破坏原角色绑定或工作目录。
- 基础权限、指派、状态转换和评论协作回归通过；未授权用户不能创建或控制机器人。
- 新增流程不替代普通 Issue 用法；未开启或未配置流程的项目仍可正常协作。
- M0 对项目身份、默认连接目标、CI 依赖和原能力建立明确的检查清单，见 `../roadmap.md`。
