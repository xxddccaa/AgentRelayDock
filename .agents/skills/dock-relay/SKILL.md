---
name: dock-relay
description: >
  Coordinate development, audits, self-evolution, B2 approvals, and board cleanup through
  AgentRelayDock (`管理 AI` / Management AI + 8+2 cross-model engineering relay) instead of
  editing target repository source code directly. Use whenever the user asks to delegate work
  to Dock / 管理 AI, run an 8+2 relay, self-develop AgentRelayDock via isolated sandboxes,
  monitor or sign off relay deliveries, resolve B2 redlines, or clean up the Dock board.
---

# AgentRelayDock 调度与自开发指南 (`dock-relay`)

> **写给所有模型（含轻量/快模型）的执行手册**：按本指南先按「第 0 节」定路由与授权边界，再逐条照抄命令与模板驱动 Dock `管理 AI` + `8+2` 研发小队，**不要自己猜 API 路径、不要自己拼参数名、不要手写轮询脚本**。

## 0. 总控工作模型、路由与授权矩阵（先定角色，再动手）

### 0.0 工作模型：单一对话入口 + 技术决策代理（Chief-of-Staff）

- **人机分工**：用户只与当前总控 AI 单线交谈，负责提出**需求、痛点与大方向**；不要求用户去 Dock 看板手工派单，也不要把明显的技术细节、常规取舍或无悬念审批反复抛回给用户拍板。
- **总控全权推进**：总控 AI 承担用户的**技术决策代理**职责，自主闭环以下全流程，最后向用户交付清晰结论与可验收结果：
  1. **调研与防过度开发**：先结合用户真实工作流判断真需求与过度设计，敢于主动砍掉高成本/低复用/与现有工具重叠的方案，并给出明确取舍理由。
  2. **看板透明派单**：自行决定在 Dock 内派给 `管理 AI`、`8+2` 小队或专用可见 Agent（如 `技术调研工程师`、`发布运维工程师`，无合适角色可先在 Dock 创建），绝不把异步委派藏在看板之外。
  3. **自主盯防与收口**：后台 `watch` 盯防，遇到明显可拍板的工程决策（如轮次上限重试/按验收事实放行、测试/CI 回归修复、沙箱验证、本地合入、交付签收与关单）直接推进，不事事请示。
- **唯一需要打断用户的边界**：仅当涉及**高危不可逆操作**（删库/删数据、破坏外部业务契约的 B2 红线、未获当次授权的外部仓库公开 `git push`/发版，或需要重启打断正在跑的稳定版任务的 `release promote`）时，才用一句话拉用户确认。

### 0.1 二维路由表（先看目标在哪台机器，再按任务性质分流）

> 总控 AI 仅运行在当前本机（如 Mac）；**摸不到远端服务器磁盘**。用户当次口头指定“你直接改/别走 8+2”时，以当次指令覆盖下表。

| 任务类型 | 目标在 **本机**（含 Dock 自身） | 目标在 **远端服务器**（如阿里云 Daemon） |
| :--- | :--- | :--- |
| **轻量排查 / 定位文件 / 查测试命令 / 查报错** | **总控直接做**（本机只读 `rg`/读文件，秒级出结论） | **直派同机只读「评审 AI」**（跳过管理 AI 少一跳；明令纯只读、不改文件、返回精确路径/行号/测试命令） |
| **深度审计 / 全仓体检 / 架构评审（不改代码）** | **直派本机「评审 AI」纯只读审查**（不塞满主对话上下文） | **直派同机「评审 AI」纯只读审查**（同机可传 `--project`） |
| **查公网/平台状态**（GitHub CI/PR、Dock 看板、Relay 状态） | **总控直接做**（`gh` / `dock-bridge.mjs` / Dock API） | **同左，总控直接做**（需读远端本地日志时派远端只读 Agent） |
| **正式改代码**（功能 / Bug / 重构，需 Review + 全量单测） | **总控调研 + 备沙箱/6 段任务书 → 派 `管理 AI` 起本机 8+2** → 后台 `watch` | **先派远端只读 Agent 摸清 File Map（若未知）→ 总控写 6 段任务书 → 派 `管理 AI`（不传 `--project`）起远端 8+2** → 后台 `watch` |
| **复杂 Epic 拆多单 / 跨机编排 / 批量看板治理** | **交 `管理 AI` 拆单排依赖** + 总控后台 `watch` 兜底 | **同左**（正文写清 `project_id` + 远端目录 + 远端小队 ID） |
| **本地合入 / 交付签收 / 沙箱验收 / 发布** | **总控直接做**（交付卡仅人类身份可签收） | **签收与看板总控直接做**；远端合入/收尾按规则派远端或等授权 |

### 0.2 分级授权矩阵（避免反复打断用户拍板）

- **看板全透明铁律（禁止隐身外包）**：凡是需要委派其他 Agent 异步执行的事情（含代码研发、只读审查、以及**已获授权的发版/推送/SSH 远端服务器升级等运维杂活**），**一律派给 Dock 里的 Agent 在 Dock 看板建单执行**（无合适角色就直接在 Dock 里创建专用 Agent，例如 `发布运维工程师`），**禁止使用 Dock 之外不可见的本地子 Agent 悄悄后台执行**，确保用户在 Dock Web 面板上全程可见进度、Transcript 与费用。
- **默认直接做（无需询问，做完汇总）**：只读排查（含派远端只读 Agent）、建独立隔离沙箱与独立 Project 绑定（不覆盖并行在跑项目）、写 6 段任务书派单、启动 8+2 或只读评审、`watch` 静默盯防；Dock 自开发 `approved` 后的全套本地收口（`sandbox up --components api[,web]` + `sandbox test` + `sandbox down` + 本地 `sandbox merge --yes` + `sandbox destroy --drop-branch`）；纯 429 额度冷却重试 / worktree 临时锁重试类非业务 B2；**已核实合入且验收绿灯**的交付卡签收与关单。
- **必须一句话确认再做（红线，除非用户当次明确放行）**：`git push` / 提 PR / 打 Release tag；修改外部仓库的 `main`/`master`；执行 Dock `release promote` 切换本机稳定版（**须先确认无活跃接力任务在跑**，防止重启中断执行）；涉及业务语义、对外契约破坏或删库/删数据的 B2 红线。

---

## 1. 五条铁律（绝对不能违反）

1. **严禁直接改目标业务源码**：一旦决定交由 Dock / `管理 AI` 落地，你只做只读调研、沙箱准备、派单、静默监听、本地合入与验收；代码改动一律由 `管理 AI` 拉起 `8+2` 小队完成。
2. **先激活环境再跑任何 Dock 命令**：每一条 shell 命令前必须先执行：
   ```bash
   source "$HOME/.local/share/agentrelaydock/activate.sh"
   ```
   并记住 `dock-bridge.mjs` 与 `dock-engine.sh` 的固定绝对路径（在任何外部仓库里都能直接调用，不必切目录猜路径）：
   ```bash
   DOCK_REPO="/Users/xd/Developer/AgentRelayDock"
   ```
3. **严禁把稳定版主仓库直接绑进 `AgentRelayDock-SelfDev`**：改 Dock 自己时，必须先用 `dock-engine.sh sandbox create <slug>` 建隔离沙箱，再把 `$HOME/.local/share/agentrelaydock/selfdev/worktrees/<slug>` 绑进 `AgentRelayDock-SelfDev`。
4. **严禁未经用户明确授权 `git push`**，严禁修改外部仓库的 `main`/`master`（仅合入本地功能分支；自开发用 `sandbox merge <slug> --yes` 做本地 fast-forward 合入）。
5. **严禁打印任何凭据**：任何命令输出、脚本或回复中不得打印 `token`、`DATABASE_URL`、`JWT_SECRET` 或密码原文；**长耗时监听一律用 `dock-bridge.mjs watch` 后台静默等待**，禁止短间隔循环轮询。

---

## 2. 一眼防呆速查表（最容易写错的 8 件事）

| 常见坑 | 正确做法（照抄） |
| :--- | :--- |
| 把 `--body-file` 写成 `--file` | `ask` 的正文文件参数**固定是 `--body-file <PATH>`** |
| 给远端机器项目（如阿里云）派单时误传 `--project` 给 Mac `管理 AI` | **跨机铁律**：向本机 Mac `管理 AI` 派**远端项目**（如阿里云 `/root/...`）时，**绝对不要传 `--project`**！把 `project_id`、远端目录与远端小队 Agent ID 写在正文里（否则会被跨机校验拦截或卡在 `waiting_local_directory`）。若直接 `ask --to "阿里云评审工程师" --project VanBlog`（Agent 与项目在同一台远端机器），则**可以**传 `--project`。 |
| 猜 UUID 或沿用旧会话 UUID | 每次新会话先跑 `node "$DOCK_REPO/scripts/dock-bridge.mjs" doctor`；多机场景用下节只读命令查实时 Agent / Runtime / Project ID。 |
| 手写 15s `curl` 轮询脚本 | **禁止手写轮询**！直接用 `node "$DOCK_REPO/scripts/dock-bridge.mjs" watch --issue AGEN-xxx --interval 20 --timeout 3600 --json` 后台运行并静默等通知。 |
| `vitest` / 测试脚本卡死 watch 模式 | 任何 Node/TS 测试命令必须带 `CI=true`，`vitest` 必须写 `vitest run`（绝不裸跑 `vitest`），所有命令必须前台同步退出。 |
| Go DB 单测在沙箱里连错库或找不到 `DATABASE_URL` | `AgentRelayDock` 沙箱跑 DB 级 Go 单测前必加：`set -a && source .env.worktree && set +a`；修改 `server/pkg/db/queries/*.sql` 后必跑 `make sqlc`。 |
| `sandbox destroy` 传 `--yes` 报错 | `sandbox merge <slug> --yes` 要加 `--yes`；**`sandbox destroy <slug> --drop-branch` 不接受 `--yes`**。 |
| 调 HTTP API 更新 Issue 状态返回 `405` | 更新 Issue 状态用 **`PUT /api/issues/{id}`**（不是 `PATCH`）；签收交付卡用 **`POST /api/issues/{id}/relay/delivery`**（`{"action":"mark_delivered"}`）。 |

---

## 3. 核心命令速查（`dock-bridge.mjs` 与 `dock-engine.sh`）

所有命令前先 `source "$HOME/.local/share/agentrelaydock/activate.sh"`，设 `DOCK_REPO="/Users/xd/Developer/AgentRelayDock"`：

### `dock-bridge.mjs` 标准命令
- **体检 & 看当前环境**：
  ```bash
  node "$DOCK_REPO/scripts/dock-bridge.mjs" doctor
  ```
- **新项目一键接入（探测技术栈 + 建 worktree + 注册项目 + 输出 6 段模板）**：
  ```bash
  node "$DOCK_REPO/scripts/dock-bridge.mjs" onboard --repo "<ABS_DIR>" --project "<ProjectTitle>" [--create-worktree <slug>]
  ```
- **注册或重绑项目目录**（远端目录加 `--remote`；默认只替换同 `daemon_id` 绑定，不误删异机目录）：
  ```bash
  node "$DOCK_REPO/scripts/dock-bridge.mjs" bootstrap --project "<ProjectTitle>" --repo "<ABS_DIR>" [--daemon-id <ID>]
  node "$DOCK_REPO/scripts/dock-bridge.mjs" rebind --project "<ProjectTitle>" --repo "<ABS_DIR>" --daemon-id <ID> [--execution-mode in_place|worktree] [--remote]
  ```
- **向管理 AI / 指定 Agent 派单**（`--body-file` 放长任务书；跨机给 Mac `管理 AI` 派远端项目时省略 `--project`）：
  ```bash
  node "$DOCK_REPO/scripts/dock-bridge.mjs" ask --to "管理 AI" [--project "<SameMachineProject>"] --title "<ShortTitle>" --body-file /tmp/dock-brief-<slug>.md --wait --timeout 600 --json
  ```
- **静默监听 1 条或多条 8+2 接力直到 `approved` / `b2_blocked` / `failed` / `paused`**：
  ```bash
  node "$DOCK_REPO/scripts/dock-bridge.mjs" watch --issue AGEN-101 [--issue AGEN-102 ...] --interval 20 --timeout 3600 --json
  ```
- **查看接力列表 / B2 阻塞 / 晨报 / 指标 / Release Notes / MR 描述**：
  ```bash
  node "$DOCK_REPO/scripts/dock-bridge.mjs" relays [--stage b2_blocked] --json
  node "$DOCK_REPO/scripts/dock-bridge.mjs" digest --since 24h --json
  node "$DOCK_REPO/scripts/dock-bridge.mjs" metrics --json
  node "$DOCK_REPO/scripts/dock-bridge.mjs" release-notes --since 24h --lang zh --format changelog
  node "$DOCK_REPO/scripts/dock-bridge.mjs" release-notes --since 24h --lang zh --format mr
  ```
- **拍板 B2 红线（需已获用户明确授权）**：
  ```bash
  node "$DOCK_REPO/scripts/dock-bridge.mjs" resolve-b2 --issue AGEN-xxx --decision <DECISION_ID> --choice <OPTION_ID|retry|accept_approved> --confirm-human-approval
  ```

### `dock-engine.sh` 自开发与发布命令（必须在 `$DOCK_REPO` 下运行）
```bash
bash scripts/dock-engine.sh sandbox create <slug>
bash scripts/dock-engine.sh sandbox up <slug> --components api          # 仅初始化/API 冒烟
bash scripts/dock-engine.sh sandbox up <slug> --components api,web      # 改了前端时必跑 api,web 生产构建冒烟
bash scripts/dock-engine.sh sandbox test <slug>
bash scripts/dock-engine.sh sandbox down <slug>
bash scripts/dock-engine.sh sandbox merge <slug> --yes                  # 仅本地 fast-forward 合入 main，不 push
bash scripts/dock-engine.sh sandbox destroy <slug> --drop-branch        # 注意：无 --yes

bash scripts/dock-engine.sh release build
bash scripts/dock-engine.sh release promote <release_id>
bash scripts/dock-engine.sh release status                              # 核验 drift: none
bash scripts/dock-engine.sh release rollback
```

---

## 4. 面向快/弱编码模型的「6 段式派单模板」（直接照抄填空）

编码角色通常配置为高性价比快模型（如 `xdcode` + `deepseek-v4.1-flash-1214 max` 或 `gemini-helium-xhigh`）。**派单前先用只读 `rg` 核实精确文件路径与可运行测试命令，再按以下 6 段写入 `/tmp/dock-brief-<slug>.md`**：

```markdown
请为 Project `<项目名>`（如跨机远端项目，补写 `project_id: <UUID>` 与远端目录 `<REMOTE_ABS_PATH>`）创建 1 个 Issue 并立即启动 8+2 接力（研发小队队长 `<LEAD_ID>`、开发工程师 `<CODER_ID>`、评审工程师 `<REVIEWER_ID>`）。

## 1. 工作区与红线
- 固定目录 / 分支：`<ABS_PATH_OR_WORKTREE>`（基线分支 `<BRANCH>` @ `<BASE_SHA>`）
- 严禁触碰：主目录 `/Users/xd/Developer/AgentRelayDock`（自开发时）、`git push`、`main`/`master`（外部项目）、`sandbox *`、`release *`。
- （多单并行 worktree 时必填）**独占文件域**：本单仅允许改动下方 File Map 列出的文件，严禁触碰并行单据的文件，确保零冲突合入。

## 2. 已核实的 File Map（禁止盲搜，按此落点修改）
- `<path/to/fileA>`（函数/符号与精确行号）：负责什么改动
- `<path/to/fileA_test>`：需新增或更新的回归用例

## 3. 改动需求（按条编号，可验证）
1. 在 `<前置条件>` 下 -> 对 `<目标>` 执行 `<具体改动>` -> 达到 `<可验证结果>`。

## 4. 明确不做（Non-Goals）
- 明确列出不改的模块/迁移（例如“零数据库迁移”、“不引入第三方依赖”、“不提交运行时注入的 `.agents/skills/`”）。
- 严禁在 `docs/` 或仓库根目录新建多余总结文档；代码注释使用英文且只写 Why。

## 5. 环境与执行约束
- 所有命令前先 `source "$HOME/.local/share/agentrelaydock/activate.sh"`。
- **非交互前台铁律**：所有测试与构建必须前台同步退出，严禁 `&`、`nohup` 或进入 watch 模式（JS/TS 测试加 `CI=true`，`vitest` 必须写 `vitest run`）。
- （仅 `AgentRelayDock` Go DB 单测）跑测前加载沙箱环境：`set -a && source .env.worktree && set +a`；修改 `.sql` 后必跑 `make sqlc`。

## 6. 测试与验收契约
- `focused_test_cmd`: `<你已确认可直接跑通的精确聚焦单测命令>`
- `full_test_cmd`: `<全量单测 / typecheck / lint / build 验收命令>`
- 验收标准：工作区除运行时托管目录（`.agents/`、`.multica/`）外无未提交业务改动、改动已本地 `git commit`、`评审工程师` `VERDICT: APPROVE` 且 `relay_submit_full_test` 附带完整交付字段。
```

---

## 5. 四种标准操作流程（SOP）

### 流程 A：普通外部项目用 Dock 异步开发（支持多 Worktree 并行）
1. **检查基线与项目绑定**：确认目标仓库在干净的功能分支上（绝不直接改 `main`/`master`）；若首次接入，跑 `dock-bridge.mjs onboard --repo <DIR> --project "<Title>"`；本机/远端重绑用 `rebind`。
2. **只读调研 + 零冲突分片**：先只读 `rg` 摸清 File Map；若同时开多单并行开发，**务必确保各单 File Map 100% 互斥无交集**。
3. **写 6 段任务书并派单**：写入 `/tmp/dock-brief-<slug>.md` → 执行 `ask --to "管理 AI"`（同机传 `--project`，跨机不传 `--project`）。从回执中记下新建的实施单号 `AGEN-xxx`（注意不要盯错派发母单号！）。
4. **后台静默监听**：启动 `dock-bridge.mjs watch --issue AGEN-xxx --interval 20 --timeout 3600 --json` 放到后台，停止调工具等待唤醒；删除 `/tmp/dock-brief-<slug>.md`。
5. **验收、本地合入与签收**：
   - `worktree` 模式：切到目标仓库功能分支，执行 `git merge --no-ff relay/agen-xxx`（不 `git push`）；`in_place` 模式：核验最新 commit 与 `git status --short`；
   - 实跑该仓库完整 lint / typecheck / test / build 验证绿灯；
   - 经人类身份签收交付卡（`POST /api/issues/{id}/relay/delivery` `{"action":"mark_delivered"}`）并将母单/子单标为 `done`（`PUT /api/issues/{id}`）。

### 流程 B：`AgentRelayDock` 隔离沙箱自开发（改 Dock 自己）
1. **确认主仓干净**：`cd "$DOCK_REPO" && git status --short` 为空，记下基线 `HEAD` SHA。
2. **建沙箱并重绑 `AgentRelayDock-SelfDev`**：
   ```bash
   source "$HOME/.local/share/agentrelaydock/activate.sh" && cd "$DOCK_REPO"
   bash scripts/dock-engine.sh sandbox create <slug>
   bash scripts/dock-engine.sh sandbox up <slug> --components api
   bash scripts/dock-engine.sh sandbox down <slug>
   node scripts/dock-bridge.mjs rebind --project AgentRelayDock-SelfDev \
     --repo "$HOME/.local/share/agentrelaydock/selfdev/worktrees/<slug>" \
     --daemon-id <LOCAL_DAEMON_ID> --execution-mode in_place
   node scripts/dock-bridge.mjs doctor   # 确认 7/7 [ok]
   ```
3. **只读调研 → 写 6 段任务书 → `ask --project AgentRelayDock-SelfDev` → `watch --issue AGEN-xxx`**。
4. **沙箱生产冒烟 + 合入 + 销毁**：
   - 仅改 Go/脚本用 `--components api`；改了 `packages/` 或 `apps/web/` 必须用 `--components api,web`：
     ```bash
     bash scripts/dock-engine.sh sandbox up <slug> --components api,web
     bash scripts/dock-engine.sh sandbox test <slug>
     bash scripts/dock-engine.sh sandbox down <slug>
     bash scripts/dock-engine.sh sandbox merge <slug> --yes
     bash scripts/dock-engine.sh sandbox destroy <slug> --drop-branch
     ```
5. **原子发布上线与清理**：
   ```bash
   bash scripts/dock-engine.sh release build
   bash scripts/dock-engine.sh release promote <new_release_id>
   bash scripts/dock-engine.sh release status   # 确认 drift: none
   ```
   然后移除 `AgentRelayDock-SelfDev` 上已销毁沙箱的失效目录资源，签收实施单交付卡并关闭母单/子单。

### 流程 C：纯只读深度审查（不改代码、不启 Relay）
- 直接 `ask --to "评审工程师"`（或远端 `阿里云评审工程师` / `小队队长`），正文首行明令：**纯只读审查，严禁修改任何文件、严禁建子单、严禁启 Relay、严禁 `git push`**，要求输出 P0/P1/P2 分级、精确文件行号实证、零冲突 File Map 与可直接运行的 `focused_test_cmd`（无缺陷返回 `FINAL_AUDIT: CLEAN`）。

### 流程 D：看板清理 & 处理 B2 阻塞
- **清理看板**：`ask --to "管理 AI" --body-file /tmp/cleanup.md --wait`（不传 `--project`），明令禁止启动/恢复任何 `relay_run`；收尾后将清理单本身也标为 `done`。
- **处理 B2 阻塞**：先 `dock-bridge.mjs relays --stage b2_blocked --json` 查看卡点；获用户授权后执行 `resolve-b2 --issue <REF> --decision <ID> --choice <OPT> --confirm-human-approval`；若命中上游 429 且重置时间较长（如 5h 窗口），不要死循环重试，记录重置时间静默等待重置后再 `resolve-b2 --choice retry`。

---

## 6. 交付后 MR 起草与双阶段发布交接（`test` MR → `cherry-pick` 生产 MR）

- **权责边界**：8+2 接力只推进到本地分支 `commit` + 评审 `APPROVE` + 全量单测 `PASS` + 生成交付卡（硬性禁止 `git push`）。之后的 `git push`、提 `test` MR、测完 `cherry-pick` 到生产分支与提生产 MR **均由人类拍板触发**；AI 仅在用户当次明确要求下协助整理本地分支与起草 MR 描述。
- **默认 MR 描述格式**（遵循 `.agents/skills/mr-delivery/SKILL.md`）：
  - **Why**：改动背景/目标（生产 `cherry-pick` 须标明来源 SHA 与 `test` MR 单号）；
  - **What & How**：核心改动点与实现方式；
  - **Impact**：影响模块、兼容性/风险/回滚点及 `test` 重点验证项；
  - **Verification**：实跑单测/构建命令结果（生产 MR 须附 `test` 环境验证结论）。
- **一键导出初稿**：可用 `node "$DOCK_REPO/scripts/dock-bridge.mjs" release-notes --since 24h --lang zh --format mr` 或 Dock Web 看板「MR 描述」导出已通过交付的 4 段式初稿，再补充业务背景后交由用户提 MR。
