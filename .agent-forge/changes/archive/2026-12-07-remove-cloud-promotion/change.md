# 清理官方云版推广入口

- L1。收起自托管网页和共享界面的营销、下载、候补名单、订阅、Star 与版本推广入口。保留 API、数据库及本地运行时连接能力。
- 验收覆盖自托管路由、工作区菜单、运行时引导、类型检查、Lint、单测和生产网页。

## 已验证

- `make env-exec ARGS='-- pnpm typecheck'` 通过，14 项。
- `make env-exec ARGS='-- pnpm --filter @multica/core --filter @multica/views --filter @multica/web --filter @multica/desktop lint'` 通过，保留原有警告。
- `make down C=api,web` 与 `make up C=api,web` 通过。API 健康，Web 生产构建后启动。
- 使用 `make env-exec` 运行本机 Playwright `promotion.config.ts`，1 项通过。检查登录跳转、营销路由 404、已登录的帮助和账号菜单，以及账单深链接回落。截图在外置环境日志目录。
- `git diff --check` 通过。
- `make env-exec ARGS='-- pnpm test'` 通过，9 项任务全绿，含 Views 779 文件和语言键校验 445 项。此前安全区扫描在并行构建时超过 5 秒，构建结束后重跑全量通过。
- 桌面生产应用、完整浏览器 E2E 和未登录到首次引导的浏览器流程未实测。引导保留终端连接与跳过的单测。
