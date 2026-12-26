# 内置 xdcode 运行时

- Daemon 自动注册 `xdcode`。Web 和桌面复用现有运行时选择和模型选择组件。模型目录由 `xdcode models list --json` 提供，已标记为不兼容的条目不会显示。
- 智能体保存目录 ID。执行时从任务配置读取对应的提供方、实际模型名和推理级别，调用 xdcode 的 `thread/settings/update` 选择模型。同名模型可使用各自的提供方。执行复用 Codex 协议的会话和 MCP 管理工具。
- 选中具体模型后，创建页和设置页显示该模型目录上报的思考档位。默认项沿用目录的默认值。显式档位通过校验后应用于新会话和续跑。未选择模型或目录未提供档位时不猜测选项。
- 现有智能体继续使用原绑定。可在创建流程选择内置 `xdcode`，再从运行机器的 `$XDCODE_HOME/config.toml` 选模型，默认配置路径为 `~/.xdcode/config.toml`。

## 验证

- `go test ./pkg/agent -run TestXdcodeCatalogAndExecution -count=1` 通过。假进程验证模型目录、带同名模型的提供方选择、不兼容模型拒绝、新线程和续跑。
- `go test ./pkg/agent ./internal/daemon/... -run 'Xdcode|BuiltinRuntime|CodexSessionsDir|RemoteMCPProviderMatrix' -count=1` 通过。隔离数据库上重跑 `go test -p 1 -parallel 4 ./pkg/agent ./internal/handler/... ./internal/daemon/...`，handler 和 daemon 主包通过，Pi 假进程、Hermes 文件权限及 Git 工作树测试存在失败。本机 Git 为 2.34.1，部分工作树用例要求 2.40 以上。用 `LC_ALL=C` 定向复跑 `TestPrepareWorktreeModeUsesPerIssueCodexSessionStore` 和 `TestFreshMigrationCarriesUnpushedBranch`，两项通过。
- `pnpm typecheck` 通过 14 个任务。`pnpm lint --filter=@multica/core --filter=@multica/views` 通过，保留既有告警。三包并跑时 core 的 analytics 用例超时并触发后一用例失败，定向复测的 analytics 与运行时相关用例通过。Docs、Views、Core 定向测试分别通过 18、473、108 项，覆盖多语言键一致性。
- `make up C=api,web,daemon` 更新 API 和 Daemon。另经 `make env-exec` 重启用户工作区 Daemon。两套工作区的模型发现 API 均与 xdcode 读取的 29 项目录 ID 和提供方一致。`make down C=web && make up C=web` 完成生产重建。
- 外置 Playwright `verification/xdcode-catalog.config.ts` 通过。在生产 Web 中选择内置 xdcode 和配置目录里的模型，确认所选目录 ID 显示在表单上。两次失败均为测试定位匹配到多个元素，收紧定位后通过。
- 本次未调用真实模型推理，未实测新内置运行时的真实管理 MCP 操作。`git diff --check` 通过。

## 思考档位验证

- `go test ./pkg/agent -run TestXdcodeCatalogAndExecution -count=1` 在修复前复现档位缺失，修复后通过。假进程核对目录档位、新会话默认值和续跑显式值。`go test ./pkg/agent ./internal/daemon/... ./internal/handler/... -run 'Xdcode|Thinking|RuntimeModel' -count=1` 通过匹配的用例。
- `pnpm --filter @multica/views typecheck` 和 `pnpm --filter @multica/views lint` 通过，Lint 保留 22 项既有告警。`pnpm --filter @multica/views exec vitest run agents/create/agent-execution-overrides.test.tsx locales/parity.test.ts` 通过 455 项。
- `make up C=api,daemon`、用户工作区 Daemon 重启、`make down C=web` 和 `make up C=web` 成功。`make env-exec ARGS="-- pnpm exec playwright test --config $AGENTRELAYDOCK_RUNTIME_HOME/verification/xdcode-catalog.config.ts"` 通过，确认生产网页显示配置目录中的四个档位并能选中 `low`。
- 本轮未修改 xdcode 配置，未调用真实模型推理，未重跑全量测试。
