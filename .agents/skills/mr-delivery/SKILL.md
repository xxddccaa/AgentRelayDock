---
name: mr-delivery
description: >
  Draft standardized Merge Request (MR) / Pull Request (PR) descriptions in the
  4-section format (Why / What & How / Impact / Verification) and assist with
  two-stage branch delivery (feature branch -> test MR -> verification ->
  cherry-pick to production MR) while strictly respecting human push/merge approval.
  Use whenever the user asks to write an MR/PR description, prepare a test MR,
  cherry-pick commits to a release/production branch, or summarize local branch
  changes for code review.
---

# MR 交付与双阶段发布规范 (`mr-delivery`)

> 本规范适用于所有本地开发与 Dock 8+2 交付后的最后一公里：起草 MR 描述、整理 `test` 分支合入与生产分支 `cherry-pick` 准备。

## 1. 红线与权责边界（绝对不能违反）

1. **禁止擅自远端写操作**：未经用户在**当前对话中明确授权**，严禁执行 `git push`、创建远端 MR/PR（如 `glab mr create` / `gh pr create`）、合并 MR 或直接修改 `test` / `main` / `master` / 生产分支。
2. **默认只做本地只读分析与文案起草**：若用户只说“帮我写 MR 描述”或“整理交付说明”，只读取 `git log` / `git diff` / 本地测试结果并输出标准 Markdown；若用户要求准备 `cherry-pick` 分支，也仅在本地新分支执行，不自动推送。
3. **严禁泄露敏感信息**：MR 描述中不得包含任何密钥、Token、内网凭据、数据库连接串或未脱敏的敏感配置。
4. **尊重目标仓库已有模板**：若目标仓库存在强制要求填写的 `.gitlab/merge_request_templates/` 或 `.github/PULL_REQUEST_TEMPLATE.md` 且用户未指定覆写，优先兼容仓库模板；否则一律使用下方的 4 段式标准模板。

---

## 2. 标准 4 段式 MR 描述模板（直接照抄填空）

```markdown
### MR 描述（Why / What & How / Impact / Verification）
- **Why**：一句话说明问题背景、触发原因或业务目标；若为生产 `cherry-pick`，注明来源（如 `Cherry-pick from <short_sha> / test MR !<id>`）。
- **What & How**：按核心改动点分条列出「改了什么 + 关键实现方式」（聚焦设计取舍与关键文件路径，不粘贴大段源码）。
- **Impact**：说明影响范围、兼容性（接口/配置/数据库迁移/上游依赖）、潜在风险或回滚方式，以及给测试/审阅者的重点关注项（无破坏性影响写明「仅影响 XXX 模块，无 DB/配置/接口破坏性变更」）。
- **Verification**：列出实际执行过的验证命令与结果（如单测、lint、build、本地复现验证；生产 `cherry-pick` MR 必须补充 `test` 环境验证结论；若涉及 UI/交互变动，在此附前后对比截图）。
```

### 编写约束（防啰嗦、防遗漏）
- 每段控制在 **1~4 条短句**，审阅者应在 30 秒内读完并判断风险。
- `Verification` **只写真实跑过且观察到结果的验证项**，禁止编造测试通过记录；未执行的检查项如实写明原因。
- 若由 AgentRelayDock 8+2 接力交付，可直接通过 `node /Users/xd/Developer/AgentRelayDock/scripts/dock-bridge.mjs release-notes --since 24h --lang zh --format mr` 或 Dock Web 看板「MR 描述」导出初稿，再按目标分支语境精修 `Why` 与 `Impact`。

---

## 3. 双阶段发布 SOP（`feat` → `test` MR → 验证 → `cherry-pick` 生产 MR）

### 阶段一：本地开发分支 → 提 `test` 分支 MR
1. **基线核验**：只读检查 `git status --short`、`git log --oneline <test_base>..HEAD`、`git diff --stat <test_base>..HEAD`，确认工作区干净、无多余调试文件或未提交改动。
2. **输出 `test` MR 描述**：套用 4 段模板，重点在 `Impact` 写清 **测试关注点**（需要回归哪些功能、是否需要改配置或清缓存），在 `Verification` 写清本地单测/构建结果。
3. **等待用户确认**：展示拟提交的分支名、commit 列表与 MR 描述，由用户决定自行推送/提 MR，或在明确授权后代执行推送。

### 阶段二：`test` 验证通过 → `cherry-pick` 到生产分支提 MR
1. **锁定要挑的 Commit**：列出本次改动对应的精确 `<commit_sha>` 列表（只挑本需求 commit，绝不顺带把 `test` 分支上他人的无关提交带入生产）。
2. **本地准备生产分支**（仅当用户明确要求协助操作时）：
   - 从最新生产基线切出独立本地分支（如 `chore/cp-<slug>` 或 `fix/cp-<slug>`），执行 `git cherry-pick -x <sha1> [<sha2> ...]`；
   - 若出现冲突，停止并向用户说明冲突文件与建议解法，绝不盲目覆盖；
   - 在生产基线上再跑一次关键聚焦单测 / 编译验证。
3. **输出生产 MR 描述**：套用 4 段模板，并在：
   - **`Why`**：显式注明来源 `Cherry-pick: <sha1>, <sha2> (from test MR !<id>)`；
   - **`Impact`**：明确生产发布风险、开关/配置依赖与回滚方案（如直接 revert 该 MR）；
   - **`Verification`**：同时写明 **`test` 环境验证结果** 与生产基线构建/单测结果。
4. **交由用户放行**：由用户确认并完成最终推送、提 MR 与合并。
