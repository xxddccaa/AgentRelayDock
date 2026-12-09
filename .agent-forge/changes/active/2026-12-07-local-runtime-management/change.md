# 本地 Runtime 与管理 AI

## 本地 Runtime

- `make down C=daemon` 和外置 `verification/fake-runtime/start.sh` 内的 `make up C=daemon` 通过。探测路径只指向外置的假 Claude 和明确不存在的其他提供方路径。Daemon 注册一个 Runtime 并连上任务唤醒 WebSocket。
- `make env-exec ARGS="-- pnpm exec playwright test -c $HOME/.local/share/agentrelaydock/verification/runtime.config.ts"` 通过 1 项。生产 Web 上确认指派后，Daemon 领取 Run，假 Claude 完成初始化和执行，API 返回 `completed`，并保存了以测试 Agent 为作者的评论。打开 Issue 的浏览器无需刷新即可看到评论。测试删除自己的 Issue，归档自己的 Agent。
- 首轮脚本选错指派菜单控件，随后补上真实登录 cookie 和指派确认。首次触发的 Run 暴露假 CLI 缺少初始化握手。补齐 Stream JSON 握手后通过。脚本、截图和日志在外置运行目录。
- 用 `make env-exec` 运行外置 `verification/runtime-go-tests.sh`，在本机受管 PostgreSQL 的一次性数据库执行 `go run ./cmd/migrate up`，再经项目 CLI 防护脚本运行 `go test ./internal/handler/... ./internal/daemon/...`。首轮 Handler 和 Daemon 主包通过，环境子包受旧 Git、中文 Git 输出和 root 权限影响。复测使用外置 Git 2.47.3、`LC_ALL=C` 和 `setpriv --bounding-set=-dac_override,-dac_read_search`，六个包通过。测试数据库已删除。
- `make env-exec ARGS='-- pnpm typecheck'` 通过 14 项。前端单测沿用任务一对同一前端源码的全量结果，任务二未修改前端源码。`git diff --check` 通过。
- 真实 Claude、Codex、agy，`@` 触发，以及会话切换和续跑本轮未测。

## 管理 AI

用户确认日常工作区事务可按授权执行。评审与审批仅适用于本身有该要求的流程。这次保留已有门禁，把范围收敛为复用业务接口的常规增量。

- 工作区 owner/admin 使用本人登录的 `multica management grant <agent-id>` 授权，通过 `multica management revoke <agent-id>` 撤销。已有 Agent 默认关闭。API 每次检查当前授权、Run 的 `mat_` 绑定和 Run 的有效管理角色。
- `/api/management/mcp` 提供项目查询、Issue、Agent、小队绑定和 Run 共 12 项工具。工具沿用业务权限、结果广播和调度。`issue_assign` 只指派，`run_trigger` 显式启动。服务端工具名单排除评审结论、审批、门禁配置和权限授予。评论保留真实作者，已有 `RequireHumanActor` 审批门禁继续生效。绑定待审版本的结构化评审仍是后续工作流规格。
- Claude 和 Codex 由 Daemon 挂载每次 Run 独立的本机 MCP 代理，代理把请求转给 Go 服务。不直接加载该 MCP 配置的提供方可调用 `"$MULTICA_CLI_PATH" management list` 和 `"$MULTICA_CLI_PATH" management call <tool> '<JSON arguments>'`，服务端使用同一鉴权和工具处理。

## 管理工具验证

- `make env-exec ARGS='-- make sqlc'` 通过。`make up C=api` 完成运行库迁移并启动 API，外置假 Runtime 脚本重启了 Daemon。
- `make env-exec ARGS="-- pnpm exec playwright test -c $HOME/.local/share/agentrelaydock/verification/management.config.ts"` 通过 1 项。假 Claude 通过 Daemon 的 MCP 代理列项目、建 Issue、建 Agent、绑定小队角色、指派、写评论、启动 Run 和读状态，并用本项目 CLI 复测工具列表与项目查询。生产 Web 在已打开的 Issue 上显示管理结果，子 Run 到达 `completed`。测试清理自己的 Issue、项目和小队，撤销管理权限并归档测试 Agent。
- 管理权限、跨工作区隔离、Run 执行与撤销回归以及本地 MCP 代理定向 Go 测试通过。全量并发运行时本地 PostgreSQL 连接数不足，使用外置测试脚本在一次性数据库以 `GOMAXPROCS=8` 运行 `go test -p 1 -parallel 4 ./internal/handler/... ./internal/daemon/... ./cmd/migrate ./internal/migrations`，8 个包通过。
- `go test ./cmd/multica` 通过。同轮 `./cmd/server` 的私有项目路由覆盖检查报告已有的本地用户审批路由缺少测试分类，本次保持该路由原样。前端 `pnpm typecheck` 和 `pnpm test` 分别通过 14 项和 9 项，命中同一前端源码缓存。`git diff --check` 通过。
- 真实 Claude、Codex、agy 的自然语言验收、`@` 触发、会话切换与续跑尚未实测。

## xdcode 真实模型验收

- `xdcode exec -c 'model_provider="<provider>"' -m deepseek-v4.1-flash --skip-git-repo-check '回复我OK'` 退出码为 0，模型回复 `OK`。真实 Claude、Codex CLI 和 agy 未调用。
- `make down C=daemon` 后按本地开发规格启动 Daemon。自定义 Runtime 用 xdcode 的 `app-server` 复用 Codex 协议，版本探测和注册通过。启动脚本及最小模型配置位于外置运行目录，原 xdcode 配置无修改。
- `make env-exec ARGS="-- pnpm exec playwright test -c $HOME/.local/share/agentrelaydock/verification/xdcode-management.config.ts"` 通过 1 项。Daemon 日志确认模型为 `deepseek-v4.1-flash`。真实模型从 Issue 读取中文指令，通过 MCP 查询项目、创建 Issue 和 Agent、绑定小队角色、指派、发起 Run 并读状态。API 核实派单和绑定，管理 Run 与假 Worker Run 均为 `completed`。验收浏览器无需刷新即可看到确认评论。
- 测试清理了专用 Issue、项目和小队，归档测试 Agent。工作区保留已授权的 `管理 AI (xdcode)` 供使用。`git diff --check` 通过。本轮未改应用源码，沿用前述 Go 和前端检查结果。真人输入、`@` 触发、会话切换与续跑未实测。

## 网页登录修复

- `make web-start` 将 API 地址保留在 Web 服务端，浏览器通过同一个网页端口访问登录和 `/ws`。外置 API 配置只信任本机回环代理。API 与生产 Web 已分别重启。
- `make env-exec ARGS='-- node --test scripts/web-dev-command.test.mjs'` 先复现两项失败，修复后 6 项通过。`make env-exec ARGS='-- pnpm test:scripts'` 使用外置 Git 2.47.3 后 192 项通过。
- `make env-exec ARGS="-- pnpm exec playwright test -c $HOME/.local/share/agentrelaydock/verification/login-origin.config.ts"` 通过 2 项。两个主机名下的密码表单都收到后端响应，`127.0.0.1` 上用开发验证码建立会话并进入工作区，应用的 WebSocket 握手返回 `101`。浏览器测试未使用用户密码。

## 通过智能体创建的版本检查

- 本地环境的 Daemon 构建遗漏了 CLI 版本，导致在线 Runtime 上报 `dev`，无法通过快速创建的版本检查。`scripts/dev-env.sh` 现在用与 `make build` 一致的 Git 标签格式注入版本。
- `bash scripts/dev-env.test.sh` 在本地已安装 CLI 的环境中提前失败，测试 profile 返回 `unknown_profile`。单独执行其中的 Daemon 构建用例，确认修复前缺少版本参数、修复后全部通过。`bash -n scripts/dev-env.sh scripts/dev-env.test.sh` 通过，`pnpm test:scripts` 使用外置 Git 2.47.3 通过 192 项。
- `go test ./pkg/agent -run TestCheckMinCLIVersion -count=1` 通过。`pnpm --filter @multica/views exec vitest run modals/quick-create-issue.test.tsx` 和 `pnpm --filter @multica/core exec vitest run runtimes/cli-version.test.ts` 分别通过 41 项和 17 项。
- 重建并重连本地 Daemon 后，数据库中的 Runtime 在线且上报可解析版本。Playwright 在生产 Web 打开管理 Agent 的快速创建窗口，填入描述后确认「创建」可用。未提交表单，也未运行模型验收。
