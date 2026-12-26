# 管理 AI 设置运行时模型费率

- 授权管理 AI 通过 MCP 查找运行时并读取、设置或清除模型费率。费率按运行时和实际报告的模型 ID 保存，使用美元／百万 token，附价格来源网址。
- 运行时用量页使用保存的费率估算尚无供应商费用的 token。默认价格和浏览器自定义价格继续用于未覆盖的模型。

## 验证

- `make env-exec ARGS='-- env HTTPS_PROXY=http://127.0.0.1:<proxy-port> HTTP_PROXY=http://127.0.0.1:<proxy-port> make sqlc'` 通过。首次直接访问 Go 代理超时，改走本机代理后成功。
- 在外置脚本创建的一次性数据库执行迁移，再运行 `go test -p 1 -parallel 4 ./internal/handler/... ./internal/daemon/... ./cmd/migrate ./internal/migrations ./cmd/multica`，9 个包通过。补齐每日用量响应断言后，`go test ./internal/handler -run TestManagementRuntimeModelPricing -count=1` 通过。
- `pnpm typecheck` 通过 14 个任务，`pnpm lint --filter=@multica/core --filter=@multica/views` 通过，保留既有告警。定向前端单测 803 项通过。`pnpm test` 首轮 Web 文本对比测试超时，`pnpm test --concurrency=2` 复测全部 9 个任务通过。
- `make up C=api,web` 更新 API，`make down C=web && make up C=web` 完成生产重建。外置 `runtime-pricing.config.ts` 的 Playwright 测试 1 项通过。真实 xdcode 根据指定公开页面取得报价，通过 MCP 保存并读回。浏览器从用量接口收到费率并显示费用，用量数据用测试专属汇总行准备，避免依赖后台汇总周期。首次等待自然汇总超时，第二次浏览器定位到机器总览，第三次通过。测试费率和测试汇总行已清理。
- 未测 <model-provider> 实际套餐费率及不提供网址的开放式搜索。`git diff --check` 通过。
