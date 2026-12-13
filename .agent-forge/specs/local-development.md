# 本地开发环境

## 范围

用现有环境管理脚本运行后端、生产 Web 和可选的本地 Daemon。执行验收默认使用外置假 Agent，调用真实 CLI 前先取得授权。
本说明管理环境位置和可复现入口，不保存实际密码、令牌、用户 ID 或数据库内容。

## 目录约定

设 `RUNTIME_HOME=$HOME/.local/share/agentrelaydock`；root 用户的运行目录在 `/root`。

| 位置 | 内容 |
| --- | --- |
| `tools/` | 按工程要求安装的 Go、进程检查工具 lsof；已有 Node / pnpm / PostgreSQL 复用系统安装 |
| `dependencies/` | 本项目 pnpm 虚拟依赖目录，依赖实体不放在 CPFS |
| `node_modules/` | pnpm 根依赖索引与公开提升的依赖链接；供外置包按 Node 规则查找依赖 |
| `$HOME/.local/share/pnpm/store/` | pnpm 共享下载仓库，不使用 CPFS 上的默认磁盘仓库 |
| `cache/`、`go/`、`tmp/` | Go 模块 / 构建缓存、Next / Turbo 缓存和持久临时目录 |
| `config/`、`profiles/` | 本地环境文件、密码 / 密钥、CLI 登录配置；目录仅本机用户可读 |
| `dev/`、`logs/` | 环境注册、进程归属、组件日志和验证日志 |
| `verification/` | 本机临时验收脚本，不随 Git 分发；长期回归测试仍放工程的测试目录 |
| `postgres/`、`data/uploads/` | 独立 PostgreSQL 数据与本地上传；数据库进程使用 postgres 用户 |
| `workspaces/` | Daemon 管理的执行工作目录 |
| `$HOME/.cache/ms-playwright/` | 与工程锁定的 Playwright 匹配的浏览器；不复用不匹配的缓存版本 |

CPFS 保留工程文件和必要薄链接 / 索引。根 `node_modules` 指向运行目录的同名目录，实际包位于外置 `dependencies/`；各 workspace 保留轻量依赖链接，Web `.next` 和 `.turbo` 指向运行目录。链接不提交。
每个 checkout 使用独立环境文件和注册记录；不能复用另一个 checkout 的数据库或复制其环境文件。

## 启动与停止

本机运行目录的 `activate.sh` 设置工具 PATH、缓存、环境文件、开发环境注册和凭据变量。
在工程根目录执行：

```bash
source "$HOME/.local/share/agentrelaydock/activate.sh"
make up C=api,web
make status
make down
```

`make down` 只停止组件，保留数据库和环境；不使用 `make destroy` 代替普通停止。

### 网页运行规则

- 默认 `make up` 先完成生产构建，再启动 `next start`；打开、刷新或切换页面不能触发源码编译或开发热更新。
- `make web-start` 通过 `REMOTE_API_URL` 在服务端转发请求。浏览器在网页当前地址请求登录、业务 API 和 `/ws`，因此只需转发 Web 端口。API 与 Web 同机时，在外置环境文件中设置 `MULTICA_TRUSTED_PROXIES=127.0.0.1/32,::1/128`，供 API 验证本机代理转发的 WebSocket 来源。
- 已运行的同模式网页可直接复用；遗留开发服务或模式变更必须先停止并按目标模式启动，不能误认其他环境的进程。
- 构建失败停止启动，不能回退 `next dev`；构建日志在环境的 `logs/web-build.log`，构建产物仍由外置 `.next` 链接承载。
- 更新源码后显式执行 `make down C=web`、`make up C=web`；构建耗时发生在发布阶段，不转嫁给访问页面的用户。
- 只有明确要求前端调试时，才执行 `make up C=web WEB_MODE=development`；调试结束后切回默认模式，不把开发服务器交作验收或用户操作入口。
- 正常页面仍下载静态资源并调用 API / 业务 WebSocket；验证实际流量与缓存，不宣称零网络开销。验收必须确认没有开发热更新连接或访问时编译。

### 环境状态与验收

实际端口、数据库名和进程归属以 `make status`、环境 manifest 和 `ENV_FILE` 为准，不在公开说明里固定机器状态。
底层 PostgreSQL 由本机 `pg_ctl` 管理；主机重启后先启动该运行目录对应的数据库实例，不借用未知的共享实例。

本机完整验收入口：`make env-exec ARGS="-- pnpm exec playwright test --config $HOME/.local/share/agentrelaydock/verification/playwright.config.ts"`。它会重启 API / Web，并只创建和清理自己的测试项目、Issue 与评论；仅在本地开发环境执行。
本机预构建网页验收入口：`make env-exec ARGS="-- pnpm exec playwright test --config $HOME/.local/share/agentrelaydock/verification/prebuilt-web.config.ts"`。它模拟限速网络，检查真实页面操作、缓存和开发请求，不重启服务；只清理自身测试数据。

### 本地 Daemon 验收

- 在外置 CLI profile 中配置 Daemon 身份和工作目录。启动前把 `MULTICA_CLAUDE_PATH` 指向外置假程序，其他本地 Runtime 的探测路径指向不存在的文件，避免探测或执行真实 CLI。
- 从工程根目录运行外置 `verification/fake-runtime/start.sh`，由脚本配置探测路径并执行 `make up C=daemon`。在 `make status` 和 Daemon 日志中检查进程归属、Runtime 注册和任务唤醒连接。停止时执行 `make down C=daemon`，API 和 Web 可以保持运行。
- 用 `make env-exec ARGS="-- pnpm exec playwright test -c $HOME/.local/share/agentrelaydock/verification/runtime.config.ts"` 验收派单。测试经 Web 确认指派，查询 Run 终态和评论作者，并检查已打开的 Issue 显示执行结果。

### xdcode 管理 AI

- Daemon 启动时探测 `xdcode`，也可用 `MULTICA_XDCODE_PATH` 指定可执行文件。创建智能体时选择该机器上的 `xdcode`，模型列表读取运行机器的 `$XDCODE_HOME/config.toml`，默认是 `~/.xdcode/config.toml`。选择项保存模型目录 ID，同名模型可按提供方区分。`MULTICA_XDCODE_MODEL` 可指定 Daemon 默认的目录 ID。
- Daemon 为 Run 准备独立的 xdcode 任务目录，保留管理 MCP 和会话续跑。模型提供方通过本机 xdcode 配置指定的环境变量获取凭据。重启 Daemon 后刷新页面即可看到新运行时。

#### 已有 Codex 自定义运行时

- 使用支持 `app-server --listen stdio://` 的 xdcode。由工作区管理员创建 Codex 协议的自定义 Runtime，命令指向外置 `bin/agentrelaydock-xdcode`。该启动脚本让 xdcode 读取 Daemon 为本次运行准备的配置和 MCP，复用现有 Run 状态回传。
- 外置 `config/xdcode-runtime/config.toml` 保存已获授权的模型提供方、模型和本地凭据。保留原 xdcode 配置。当前本地环境用以下命令启动，也继续保留假 Worker 供验收使用。

```bash
runtime_root="$HOME/.local/share/agentrelaydock"
source "$runtime_root/activate.sh"
make down C=daemon
CODEX_HOME="$runtime_root/config/xdcode-runtime" bash "$runtime_root/verification/fake-runtime/start.sh"
```

- 将 Issue 指派给已获管理授权的 `管理 AI (xdcode)` 即可运行描述里的指令。运行真实模型前确认已获授权，再用 `make env-exec ARGS="-- pnpm exec playwright test -c $runtime_root/verification/xdcode-management.config.ts"` 复测。

## 自研引擎命令索引

Release 槽、原子升级和候选沙箱由 `scripts/dock-engine.sh` 提供，对话桥由 `scripts/dock-bridge.mjs` 提供；两者只读写 `RUNTIME_HOME` 与各自的临时目录，不连接未点名的环境。

| 命令 | 作用 |
| --- | --- |
| `make dock-build` / `dock-promote` / `dock-rollback` / `dock-status` | 构建当前提交的 Release；排空、备份、迁移、切换并做四道健康检查；回到上一个 Release；查看当前槽与漂移 |
| `make sandbox-create SLUG=x` 及 `sandbox-up` / `-test` / `-status` / `-down` / `-destroy` / `-merge` | 候选 worktree 与独立数据库、端口、依赖的试车场；`sandbox-merge` 只快进本地 `main`，不推送 |
| `node scripts/dock-bridge.mjs doctor` | 检查接口、凭据、Relay 团队、项目和待决策 B2 |
| `node scripts/dock-bridge.mjs bootstrap [--project T] [--repo DIR]` | 确保自研项目存在并挂上本地仓库 |
| `node scripts/dock-bridge.mjs ask --to AGENT --body TEXT [--issue REF] [--wait]` | 向 Agent 提问或派活；`--wait` 等到新 Run 结束并回显回复 |
| `node scripts/dock-bridge.mjs relays [--stage S]` | 列出 8+2 Relay 与待决 B2 |
| `node scripts/dock-bridge.mjs metrics [--json]` | 输出工作区级 8+2 可观测性统计指标 |
| `node scripts/dock-bridge.mjs resolve-b2 --issue REF --decision ID --choice OPT --confirm-human-approval` | 记录人工对 B2 红线的决定；缺少确认参数时拒绝，且不发任何请求 |

关键参数避坑：
- `ask` 传入长文本正文时用 `--body-file PATH`，不要把多行内容塞进 `--body`。
- `sandbox merge <slug> --yes` 需要显式 `--yes`；而 `sandbox destroy <slug> --drop-branch` 不带 `--yes`。
- `GET /api/issues/{id}/relay` 返回 `{ run, decisions }` 两个字段（当前 Run 与决策列表），按此结构解析，不要当成单一 Run 对象。

桥默认读取注册表中稳定环境的 profile，也可用 `--profile`、`--api-url` 加 `--token-file` 或 `DOCK_*` 环境变量指定；凭据文件必须仅属主可读，输出会遮蔽令牌和数据库地址。

### 自举工作区与登录约定

- 稳定控制面工作区：`agentrelaydock`（Web 入口 `http://localhost:13349/agentrelaydock/issues`，自举项目 `AgentRelayDock-SelfDev`）。
- 本地登录账号约定：默认控制面账号为 `dev@localhost`（非生产环境下密码框可直接输入 `MULTICA_DEV_VERIFICATION_CODE`，默认 `888888` 登录；本地注册账号名同样允许包含 `@` 的地址形式）。
- 个人工作区协作方式：可通过工作区成员邀请将个人账号加入 `agentrelaydock` 共享查看，或在个人工作区「设置 → API tokens」生成个人 Token 供 `dock-bridge.mjs --token-file <文件> --workspace <slug>` 接入。

## 安装与验证约束

- Go 按 `server/go.mod` 指定版本安装，下载后校验官方发布的 SHA-256；不随意升级技术栈。
- PostgreSQL 未安装 `pg_bigm`，按既有迁移条件跳过该扩展；本项不验收扩展相关检索能力。
- pnpm 安装使用锁文件，`store-dir` 和 `virtual-store-dir` 指向上述外置位置；不提交依赖实体或本地配置。
- 本工程启用公开依赖提升（`shamefully-hoist`）；包实体与根依赖索引必须同处运行目录。只迁出虚拟依赖目录会使外置包找不到提升的依赖，安装退出码不能替代业务页面编译验证。
- 迁移依赖或索引的实际位置后，停止 Web 并清理运行目录的 Next 构建缓存，再完成生产构建并检查登录后的业务页面；首页返回 200 不能替代构建与业务验证。
- lsof 必须能识别 Next 的监听进程；旧版本漏识别含未闭合括号的 Linux 进程名。本机使用官方校验和验证后的 4.99.7，不改环境脚本的进程归属规则。
- Turbopack 不编译 workspace 根之外的依赖；`web-build` 使用 Next 自带 Webpack，显式开发调试通过 `NEXT_DEV_ARGS=--webpack` 选择同一编译器，不把构建根扩到整个文件系统。
- 当前工程无需 Python 环境，不因为“规范化环境”额外安装 Python、venv 或 Conda。
- 访问 GitHub 使用用户指定代理；公司 GitLab 直连。代理与凭据只属于本机配置。
- Linux 进程加固会让缺少 `CAP_SYS_PTRACE` 的容器无法用 lsof 核验服务端口归属。本机纯测试环境使用已有 `MULTICA_ALLOW_PROCESS_DUMP=true` 调试开关，并执行 `ulimit -c 0`；此时同用户进程可能读取服务内存，不接入生产凭据，生产默认保持加固。
- 不绕过端口、pid、commit 和启动时间核验；不能把其他进程的 `/health` 当成本工程启动成功。
- 环境注册的测试在独立临时目录运行，不继承实际账号、工作区或环境文件；浏览器测试用 `make env-exec ARGS="-- pnpm exec playwright test ..."` 注入外置配置，数据创建与清理由 `TestApiClient` 管理。
- 运行状态和验证结果见 `../STATE.md` 与对应工作单。
