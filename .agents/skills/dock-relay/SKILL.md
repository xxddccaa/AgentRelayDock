---
name: dock-relay
description: >
  Coordinate tasks through AgentRelayDock (`管理 AI` / Management AI + 8+2 cross-model engineering
  relay) instead of editing repository code directly. Use when delegating development to Dock,
  self-developing `AgentRelayDock` via isolated sandboxes, monitoring 8+2 relays, resolving B2
  human redlines, or cleaning up the issue board.
---

# AgentRelayDock 调度与自开发指南 (`dock-relay`)

当用户明确把开发工作交给 Dock（如“让管理 AI 干”、“用 Dock 跑一单”、“启动自开发”、“清一下 Dock 看板”）时，按本指南将需求转化为精准任务书并驱动异步闭环，避免在新会话里猜错接口或写出对便宜编码模型不友好的模糊派单。

## 1. 铁律与职责边界
1. **严禁直接代改业务源码**：一旦决定交由 Dock / `管理 AI` 落地，总控 Agent 只负责前期只读调研、隔离沙箱生命周期、编排派单与验收上线；业务代码改动全部由 `管理 AI` 拉起 `8+2` 小队完成。
2. **严禁沙箱/主仓库混用**：自开发 `AgentRelayDock` 时，绝不能把稳定版主工作区 `<REPO_ROOT>` 直接绑进 `AgentRelayDock-SelfDev`，必须先建隔离沙箱再绑定 `$HOME/.local/share/agentrelaydock/selfdev/worktrees/<slug>`。
3. **严禁未经授权 `git push`**：`sandbox merge` 只做本地 fast-forward 合入 `main`，未经用户明确要求绝不推送远端。
4. **严禁泄露凭据**：任何脚本、命令输出和回复中严禁打印 `token`、`DATABASE_URL`、`JWT_SECRET` 或密码原文；只用脚本在内存读取 profile。
5. **长耗时一律静默等待**：调用 `dock-bridge.mjs ask --wait` 或挂台监控后台 Relay 时，优先设置长超时（如 `3600` 秒 / `NotificationTimeoutSeconds: 3600`）并等待事件唤醒；避免短间隔高频轮询空耗上下文。

---

## 2. 环境速查与实操避坑

- **环境激活（执行任何 `go` / `pnpm` / `dock-engine.sh` / `lsof` 前必先 source）**：
  ```bash
  source "$HOME/.local/share/agentrelaydock/activate.sh"
  ```
- **运行目录与 Profile 位置**：`$HOME/.local/share/agentrelaydock/profiles/<stable-profile>/config.json`（Web 入口 `http://localhost:<WEB_PORT>/<workspace>/issues`）。
- **推荐的异构高性价比 8+2 团队配比**：
  - `开发工程师`：快而省的编码模型（如 `deepseek-v4.1-flash` 高思考档）——严格按 6 段任务书和 File Map 施工；
  - `评审工程师`：强推理异构模型（如 `<reviewer-model>` 高思考档）——独立只读审查找茬；
  - `管理 AI` / `研发小队队长`：强推理模型——负责 Pre-flight 调研、Issue 拆解与 `B1` 仲裁。
  - 每次接手新会话先运行 `node scripts/dock-bridge.mjs doctor`（或查询 `/api/agents`、`/api/daemons`）获取当前活跃的 Agent ID 与 Daemon ID，不要硬编码旧环境 UUID。

### 核心 CLI 与接口注意点
- **`dock-bridge.mjs`**（位于主仓库 `scripts/dock-bridge.mjs`）：
  - `doctor`：核验 `/health`、登录态、Workspace、Runtimes、Relay 团队、`AgentRelayDock-SelfDev` 绑定目录和待决 B2。
  - `bootstrap --project <TITLE> --repo <DIR> [--daemon-id <ID>]`：为普通外部仓库注册/绑定 Dock 项目。
  - `ask --to <AGENT_ID_OR_NAME> (--body TEXT | --body-file PATH) [--project <TITLE_OR_ID> | --issue <REF>] [--title TEXT] [--wait] [--timeout 600] [--json]`
    - 注意正文文件参数是 **`--body-file`**（不是 `--file`）；长回复直接 `--body-file /tmp/...`。
  - `relays [--stage S] [--json]`：返回 `{ relays: [...] }` 汇总全部 8+2 Run 状态。
  - `metrics [--json]`：输出工作区级 8+2 可观测性统计指标。
  - `resolve-b2 --issue <REF> --decision <ID> --choice <OPT> --confirm-human-approval`：人工拍板 B2 红线。
- **`dock-engine.sh`**（位于主仓库 `scripts/dock-engine.sh`）：
  - `sandbox create <slug>` / `sandbox up <slug> [--components api,web]` / `sandbox test <slug>` / `sandbox down <slug>`
  - `sandbox merge <slug> --yes`：仅本地 fast-forward 合入 `main`（带 `--yes`）
  - `sandbox destroy <slug> --drop-branch`：**不接受 `--yes`**，仅用 `--drop-branch` / `--force`
  - `release build` / `release promote <release_id>` / `release status` / `release rollback`
- **HTTP API 关键字段**：
  - `GET /api/issues/{id}/relay` 返回 `{ run, decisions }`（**注意字段是 `d.run` 而非顶层扁平对象**，如 `d.run.stage`、`d.run.round`、`d.run.active_task_id`、`d.run.delivery`）。
  - `POST /api/projects/{id}/resources` 绑定工作目录的合法结构：
    ```json
    {
      "resource_type": "local_directory",
      "label": "<label>",
      "resource_ref": {
        "local_path": "<abs_path>",
        "daemon_id": "<daemon_id>",
        "execution_mode": "in_place",
        "label": "<label>"
      }
    }
    ```

---

## 3. 面向便宜编码模型的「6 段式派单模板」

`开发工程师` 默认运行低成本编码模型（按精确清单修改又快又省，但盲搜全仓或猜测隐含边界容易漏改或误改），**派给 `管理 AI` 和写入 Issue 的任务书必须包含以下 6 段**（由上游先只读 `rg` 摸清落点后再下发）：

```markdown
请为 Project `<项目名>` 创建 1 个 Issue 并立即启动 8+2 接力（研发小队队长 `<LEAD_ID>`、开发工程师 `<CODER_ID>`、评审工程师 `<REVIEWER_ID>`）。

## 1. 工作区与红线
- 固定目录：`<WORKTREE_ABS_PATH>`（分支 `<BRANCH>`，基线 `<BASE_SHA>`）
- 严禁触碰：主目录 `<REPO_ROOT>`（自开发时）、`git push`、`sandbox *`、`release *`。

## 2. 已核实的 File Map（禁止盲搜，按此落点修改）
- `<path/to/fileA>`：说明负责哪个函数 / 类型 / 配置
- `<path/to/fileA_test>`：说明需同步补齐或修改哪几个用例

## 3. 改动需求（按条编号）
1. 在 `<前提>` 下 -> 对 `<目标>` 执行 `<具体改动>` -> 达到 `<可验证结果>`。

## 4. 明确不做（Non-Goals）
- 列出邻近目录/模块/通用夹具/迁移文件（例如“零数据库迁移”、“不动某模块”、“不提交运行时注入的 `.agents/skills/`”）。
- 严禁在 `docs/` 或仓库根目录新建多余总结文档；代码注释使用英文且只写 Why。

## 5. 环境与执行约束
- 所有命令前先 `source "$HOME/.local/share/agentrelaydock/activate.sh"`。
- **所有测试/构建命令一律前台同步等待退出**，严禁 `&`、`nohup`、后台任务或先回“还在跑”。
- （Node/Web 仓库适用）删除/增减 workspace 包后运行 `pnpm install --offline` 再测 `--frozen-lockfile`；Web 生产构建走 `make web-build`（webpack），避免 Turbopack 外置链接限制；若宿主机 `git < 2.38` 导致 migration 编号脚本报错且本单零迁移，可按 `.agent-forge` 规范排除该单一测试文件。

## 6. 测试与验收契约
- `focused_test_cmd`: `<直接可跑的精确单测命令>`
- `full_test_cmd`: `<直接可跑的全量检查/构建命令>`
- 验收标准：工作区 `git status --short` 干净、改动已本地 `git commit` 在目标分支、`评审工程师` `VERDICT: APPROVE` 且 `relay_submit_full_test` 附带完整交付字段。
```

---

## 4. 三种标准操作流程（SOP）

### 流程 A：Dock 自开发（`AgentRelayDock` 改自己）
1. **检查基线**：确认 `<REPO_ROOT>` 在干净 `main` 上；记住基线 commit SHA。
2. **准备隔离沙箱**：
   ```bash
   source "$HOME/.local/share/agentrelaydock/activate.sh"
   cd "<REPO_ROOT>"
   bash scripts/dock-engine.sh sandbox create <slug>
   bash scripts/dock-engine.sh sandbox up <slug> --components api
   bash scripts/dock-engine.sh sandbox down <slug>
   ```
3. **重绑 `AgentRelayDock-SelfDev` 到沙箱目录**：通过 API 删除旧 `local_directory` 资源，仅绑定 `$HOME/.local/share/agentrelaydock/selfdev/worktrees/<slug>`（`execution_mode: "in_place"`），运行 `node scripts/dock-bridge.mjs doctor` 确认 `7/7 [ok]`。
4. **只读调研 + 下发 6 段式任务书**：先用 `rg` 核实 File Map 与命令，写出 `/tmp/selfdev-brief-<slug>.md`，执行：
   ```bash
   node scripts/dock-bridge.mjs ask --to <MANAGER_ID> --project AgentRelayDock-SelfDev --title "<Title>" --body-file /tmp/selfdev-brief-<slug>.md --wait --timeout 600 --json
   ```
   核实新建 Issue 的 `stage=coding` 且 `active_task_id` 非空。
5. **挂起静默后台监听**：起 1 个后台轮询脚本，每 15s 请求 `GET /api/issues/{id}/relay`，读取 **`d.run`** 与 **`d.decisions`**：
   - 当 `d.run.stage` 进入 `approved`、`b2_blocked`、`failed`、`paused` 时退出；
   - 加入 **>45s 孤立无任务保护**：若 `!d.run.active_task_id && pendingDecisions === 0` 持续超过 45 秒，报错退出排查。
   - 若命中 `b2_blocked`：汇报给用户，由用户拍板或用 `dock-bridge.mjs resolve-b2` 决策后继续监听。
6. **验收集成与原子升级**：
   - 检查沙箱 `git status --short` 干净、`git diff --name-only <base>..HEAD` 未越界、`delivery` 交付卡真实可查；
   - 执行 `sandbox up <slug> --components api,web && sandbox test <slug> && sandbox down <slug>`；
   - 主仓库合入并同步锁文件（如删改了 workspace 包/锁文件，补跑 `pnpm install --offline --frozen-lockfile`）：
     `bash scripts/dock-engine.sh sandbox merge <slug> --yes`
   - 构建并切换稳定版：
     `bash scripts/dock-engine.sh release build` -> `bash scripts/dock-engine.sh release promote <new_release_id>` -> `bash scripts/dock-engine.sh release status`（确认 `drift: none`、`api/web/daemon` 均为新 commit，若改动了预设提示词则同步 `PUT /api/agents/{id}`）；
   - 收尾清理：
     `bash scripts/dock-engine.sh sandbox destroy <slug> --drop-branch`，移除 `AgentRelayDock-SelfDev` 上已失效的沙箱目录资源，删除临时 brief 文件，通知 `管理 AI` 将本轮派发单与实现单标记 `done`，最后检查 `doctor` 与 `metrics --json`。

### 流程 B：普通外部项目用 Dock 异步开发
1. 先为目标仓库准备独立的开发分支或 git worktree（确保干净且与主工作流隔离）。
2. 调用 `node scripts/dock-bridge.mjs bootstrap --project "<ProjectTitle>" --repo "<WorktreeDir>"` 绑定项目与 8+2 团队。
3. 同样先做只读 `rg` 摸清 File Map 和测试命令，按 **6 段式模板** 写 brief 并 `ask --to 管理 AI --project "<ProjectTitle>" --body-file ... --wait`。
4. 挂起后台监听直到 `approved`，之后核查 diff 与实跑测试，再询问/交付用户合入（未经许可不 push）。

### 流程 C：清理看板状态 & B2 审批
- **清理看板**：当只需 `管理 AI` 更新 Issue `status`（不跑代码、不启 Relay）时，用 `dock-bridge.mjs ask --to 管理 AI --body-file /tmp/cleanup.md --wait`（不传 `--project`，避免受未绑定目录影响），明确禁止新建 `relay_run`，最后通过 `GET /api/issues` 复核结果。
- **处理 B2 阻塞**：先用 `node scripts/dock-bridge.mjs relays --stage b2_blocked` 查看卡点与选项；获得用户明确拍板后，执行 `dock-bridge.mjs resolve-b2 --issue <REF> --decision <ID> --choice <OPT> --confirm-human-approval`（或引导用户在 Web / 飞书卡片点击审批）。
