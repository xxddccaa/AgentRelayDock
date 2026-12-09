# 第三项 — 极简登录面板与用户名密码注册审批

- 状态：进行中；路线为 `aforge-5-change`（L1）。
- 目标：
  1. 撤掉未登录 `/`、`/zh` 等路径的原厂介绍页，直接进入 `/login`；已登录仍进工作区。
  2. 登录页仅保留「用户名」「密码」2 个输入框与「登录」「注册」按钮（默认隐藏邮箱验证码与 Google OAuth 入口）。
  3. 首次启动（0 有效用户）注册的用户自动成为系统管理员并直接激活；后续注册由部署开关控制，开放时新用户进入待审批状态（`pending`），需管理员审批通过后才能登录。
- 不做：全局重命名 `@multica/*` 包、删除旧 API 兼容性、Android 端改造、提交或推送。

## 验证清单

- [x] 数据库迁移与 sqlc 生成通过（`781_user_local_auth`、`782_user_username_unique_idx`，含 `server/cmd/migrate/main.go` 并发索引注册与 `make sqlc`）。
- [x] Go 后端单测通过（`go test ./cmd/migrate ./internal/migrations`、`go test ./internal/auth ./internal/handler -run "TestHashAndVerifyPassword|TestLocalAuth"`），覆盖输入校验、关闭注册阻断、开启注册待审批、管理员审批通过/拒绝、用户名密码登录与非管理员 403 门禁。
- [x] 前端类型检查、Lint 与单测通过（`pnpm typecheck`、`pnpm --filter @multica/core --filter @multica/views --filter @multica/web lint`、`@multica/core` 293 文件、`@multica/views` 779 文件）。
- [x] 本地生产环境重启并通过 `curl` 实测：`GET /zh` 与 `GET /` 均 `307` 重定向至 `/login`（`/zh` 保留 `multica-locale=zh-Hans`），`/api/config` 返回 `allow_signup` 与 `needs_setup`。
- [ ] 未运行全量 `make test` / Playwright 浏览器交互测试（可在下一步需要时补充）。
