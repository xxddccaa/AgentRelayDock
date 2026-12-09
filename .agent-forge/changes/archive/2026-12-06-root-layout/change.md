# 首个任务 — 根目录文件归位

- 状态：完成；仅完成结构整理，后续功能等待用户指定。
- 路线：`aforge-8-tidy`；文档 / 状态部分为 T0，变体配置归位与引用更新为 T1。
- 范围：归位和路径验证，不改变源码业务逻辑、默认启动入口、CLI / API 语义。
- Git：沿用当前 checkout，保留已有未提交修改；不新建分支、暂存、提交或推送。

## 诊断与边界

| 项目 | 实测范围 | 本次处理 |
| --- | --- | --- |
| 根目录文件 | 41 个；10 份候选文档约 278 KiB | 文档按 CLI、自托管、产品方向、README 语言归类 |
| 变体配置 | 2 份 Playwright 配置、2 份 Dockerfile | 移到相应 `e2e/` 和 `docker/`，同步使用方 |
| 标准入口 | README、AGENTS、CLAUDE、贡献 / 安全文档、锁文件、默认 Compose / Docker / 工具配置 | 保留自动发现和现有运行方式 |
| 既有模块边界 | `apps/`、`packages/`、`server/`；移动端按约定独立 | 不合并业务模块，不当作重复目录处理 |
| 巨型文件 | Daemon 11951 行、Agent handler 3688 行、Agent types 1545 行 | 不属于本任务，不拆分 |
| aforge 记忆 | STATE 33 行、constitution 53 行、4 个业务域 | 纠正已澄清但过时的约束，保持快照上限 |

## 完成布局

- `docs/cli/`：CLI 安装和 Daemon 指南。
- `docs/self-hosting/`：自托管、进阶和 AI 安装说明。
- `docs/product/`：产品方向及语言版本。
- `docs/readme/`：README 语言版本；根 README 保留主入口。
- `docker/`：Web / collab Dockerfile 变体，与现有 entrypoint 同域。
- `e2e/`、`e2e/perf/`：各自 Playwright 变体配置。
- 根文件数实测：41 → 27；文件内容保留，不为更低数量搬动工具链默认入口。

## 验证与执行顺序

- [x] 将本轮澄清同步到 STATE、工程约定、规格与 0002 决策；旧基线草稿暂缓归档。
- [x] 运行现有 scripts / docs 基线；补齐文档链接、构建上下文与配置目录的结构回归。
- [x] 先归位文档，更新相对链接、MDX include、缓存输入、CI 路径和上传规则。
- [x] 再归位变体配置，保持 Playwright 测试目录与 Docker build context 不变。
- [x] 跑 scripts / docs 相关检查及配置 dry-run，核对没有遗留旧路径或新增损坏链接。
- [x] 更新长期目录职责、记录实际验证结果并归档本工作单；完成后等待下一项。

## 验证结果

- `node --test scripts/repository-layout.test.mjs scripts/ci-scope.test.mjs`：90 / 90 通过。
- `pnpm --filter @multica/docs test`：14 个文件、1374 / 1374 通过。
- `pnpm test:scripts`：185 / 186 通过。唯一失败为 `scripts/check-migration-numbers.test.mjs:73`，临时仓库合并退出 128；整理前基线也失败，未修改该测试或放宽门禁。
- `bash scripts/perf-compare.test.sh`：生命周期和报告用例通过，使用测试假命令，不启动实际性能环境。
- `pnpm exec playwright test --list --config=<配置路径>`：默认配置 152 项 / 59 文件，iframe 6 项 / 1 文件，perf 21 项 / 12 文件；只列举，不运行浏览器。
- `node scripts/check-test-cache-inputs.mjs`、3 个改动脚本的 `node --check`、`git diff --check` 通过。
- 10 份归位 Markdown 的 97 个本地链接 / 图片引用可解析；Vercel 仍允许嵌入 AI 自托管文档，排除其他归位说明。
- Dockerfile 和 release / self-host 构建引用存在，build context 保持仓库根目录；未运行容器构建或 Compose 配置测试。

## 回滚与未验证项

以一一对应的移动清单与只涉及路径的 diff 为回滚依据，不撤销用户原有修改，不使用整仓 reset。
本环境没有 Docker Compose 子命令；不得把静态路径检查说成容器构建或运行验证。
不启动真实 Agent，不执行数据库迁移，不为无关基线失败修改业务或测试规则。
