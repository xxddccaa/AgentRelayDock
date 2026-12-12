# 02 — 从零上手指南与 Management Bot 实战

> 这份指南解决“**打开 AgentRelayDock 之后不知道从哪下手、不敢点按钮**”的问题。按顺序走一遍，5 分钟内能跑通 **管理机器人建队 + 单 Issue 8+2 接力 + B2 审批 + 多任务看板筛选**。

---

## 第一步：确认本地环境全部就绪

在项目根目录 `<REPO_ROOT>` 检查运行状态：

```bash
source "$HOME/.local/share/agentrelaydock/activate.sh"
make status
```

正常使用时应当看到以下关键组件处于 `running` 且 commit 与当前 `main` 一致：
- `api`：默认 `http://localhost:18429`
- `web`：默认 `http://localhost:13349`（打开 <http://localhost:13349/agentrelaydock/issues> ）
- `database`：PostgreSQL 持久化库
- **`daemon`**（极重要）：本地真正拉起 `claude` / `xdcode` / `codex` / `pi` CLI 干活的执行守护进程。如果 `make status` 提示 `daemon stale` 或 `stopped`，执行：
  ```bash
  make up C=daemon
  ```

> **为什么提示词与 Agent 运行离不开 Daemon？**  
> Web 与 API 只管状态机和派单（把任务写进 `agent_task_queue`），真正把任务拉下来、在本地仓库目录里注入 `CLAUDE.md` / `AGENTS.md`、启动 CLI 子进程、挂载 MCP、流式回传工具调用并上报终态结果的，就是本机运行的 **`daemon`**。如果只有 API 和 Web、没有健康运行的 `daemon`，任务会一直停留在 `queued`。

---

## 第二步：搞定 Agent 团队（手工配 vs 让 Management Bot 自动配）

跑通 `8+2` 研发接力，至少需要工作区内有 **2 个未归档且已绑定在线 Runtime 的 Agent**，推荐配齐 **3 个角色**：

| 角色 | 建议绑定的底层 CLI/模型思路 | 在 8+2 里的职责 |
| --- | --- | --- |
| **Coder Agent（编码）** | 如 Claude (`claude-sonnet-5-5` / `deepseek-v4.1-flash`) | 实现功能、修评审问题、日常只跑相关定向测试、`APPROVE` 后跑全量测试 |
| **Reviewer Agent（评审）** | 建议异构视角（如 xdcode `gpt-6.1-sol` 或另一独立模型/独立指令的 Agent） | 核对 Diff 与测试，输出 `VERDICT` 与 `[A]/[B1]/[B2]/[D]` 分级意见（服务端禁止与 Coder 同 ID，防自编码自审） |
| **Lead Agent（总控，可选）** | 规划/架构视角 Agent | 遇到 `[B1]` 模块内取舍时自动出场，对照 `.agent-forge` / 项目规格拍板，省得来打扰人；不配则 `[B1]` 自动转给人类 `[B2]` 处理 |

### 进阶玩法：启用并用好 **Management Bot（管理机器人）**

如果你不想每次在界面上一个一个点“新建 Agent / 绑定 Squad / 建 Issue / 改说明”，可以只先建好 **1 个管理 Agent** 并给它授权：

#### 1. 如何授予管理权限
在终端用 Workspace Owner 或 Admin 身份运行 CLI 授权（`agent-id` 可在 Team 页面或 `multica agent list` 查到）：

```bash
multica management grant <agent-id>
# 如需收回权限：
multica management revoke <agent-id>
```

也可以直接调用 HTTP 接口：`PUT /api/agents/{id}/management`（传入 `{"management_enabled": true}`）。

#### 2. 授权后它获得了什么超能力？
当被授予 `management_enabled=true` 的 Agent 执行任务时：
- **对支持远程 MCP Broker 的运行时**（如 `claude`、`codex` / `xdcode` 等），Daemon 会在每次启动 Run 时在本地开一个临时随机端口代理，自动在它的运行时配置中挂载名为 **`multica-management`** 的 MCP Server（免暴露长期明文密钥，内部携带该 Run 的作用域 Token 转发至 `/api/management/mcp`）。
- **对不支持 MCP 的运行时**，Daemon 会在指令中提示它改用 CLI：`multica management list` 和 `multica management call <tool> '<JSON>'`。
- **它的权限边界与人类安全护栏**：该机器人使用你的 Workpsace Run Token，遵循你当前的权限，并且服务端写入了强制约束——它 **只能报告服务端明确返回成功的操作**，**不能代替绑定好的 Reviewer 擅自宣布评审通过，也不能跳过既定人类审批门槛**。

#### 3. Management Bot 目前拥有的全部 32 个内置工具
来自 `server/internal/handler/agent_management.go` 的真实工具白名单：

- **项目与 Issue**：`project_list`、`project_resources`（查看项目绑定的本地目录与仓库）、`project_resource_add`（为项目绑定本地目录或仓库）、`project_resource_remove`（解绑项目资源）、`issue_create`、`issue_list`、`issue_get`（查看单条 Issue 详情）、`issue_update`（更新已有 Issue 的标题、描述、状态、优先级或所属项目，不自动发 Run）、`comment_list`（分页查看评论）、`issue_assign`（只指派不立即发 Run）、`comment_post`（发评论，会正常触发 @ 路由）
- **Agent 与小队管理**：`agent_list`、`agent_create`、`agent_update`（含更新 `model` 与 `thinking_level`）、`squad_list`（列出工作区小队及成员摘要）、`squad_bind_roles`
- **执行控制**：`run_trigger`（为 Issue 当前负责人触发 Run）、`run_status`、`run_cancel`、`task_list`（分页查看 Issue 历史 Run）、`task_messages`（分页读取 Run 执行记录）
- **Runtime 与成本模型定价**：`runtime_list`、`runtime_model_pricing_list`、`runtime_model_pricing_set`、`runtime_model_pricing_remove`
- **8+2 接力控制**：`relay_metrics`（只读工作区级观测汇总：各阶段 run 数、首轮一次通过率、第 9 轮清场挽救率、B1 人类推翻率、结构化 MCP 提交数、累计耗时与 Token/Cost；未加入的私有项目不计入）、`relay_list`（按阶段筛选、B2 阻塞优先）、`relay_get`、`relay_start`（指定 Coder / Reviewer / 可选 Lead 与测试命令；重跑时省略测试命令会保留原值）、`relay_pause`、`relay_resume`、`relay_update_commands`（在 `approved` 前原地修改测试命令而不重置轮次；若正处于活跃全量测试或有待决 B2 红线则拒绝修改）

> `relay_decision_resolve` 故意不在清单里：B2 人类红线（改 DDL/迁移、公开 API 或跨模块契约、跨仓/不可逆操作、需求歧义、轮次或全量测试耗尽）必须由人拍板。管理机器人可以启动、暂停、恢复接力，但不能替人批准红线决定。
>
> `relay_start` 有两道保护：存在待处理的 B2 决定时，管理机器人重跑会被拒绝（避免绕过红线）；重跑时省略 `focused_test_cmd` / `full_test_cmd` 会沿用已保存的命令，不会把 `full_testing` 安全闸门清空。人通过 Issue 工作台重跑仍可显式清空命令。

#### 4. 日常怎么和 Management Bot 对话（示例）
在 **Chat** 或某条 Issue 里 `@管理机器人`（把工作流引导给它）：
> “查看当前可用的 runtime，并在该 runtime 下帮我创建两个 Agent：一个叫 `RelayCoder`（擅长 Go/TS 编码与修补），一个叫 `RelayReviewer`（专注严格 Diff 审查，按 A/B1/B2/D 分级），然后给我新建一张标题为‘优化登录鉴权日志’的 Issue 并分配给 `RelayCoder`。”

> “给刚建的 Issue 用 `RelayCoder` 当 Coder、`RelayReviewer` 当 Reviewer 起一条 `8+2` 接力，定向测试跑 `go test ./internal/...`，全量跑 `make check`。卡在 B2 时把红线标题和选项报给我，由我来拍板。”

*(说明：管理机器人现在可以通过 `relay_start` 直接起跑 `8+2 Relay`，用 `relay_get` / `relay_list` 查进度，用 `relay_pause` / `relay_resume` 暂停恢复；但 `relay_decision_resolve` 刻意不提供——凡是需要人拍板的 B2 红线，仍必须由人打开 Issue 工作台或 `Relay Overview` 点 `Approve & Resume`。)*

---

## 第三步：在 Issue 页使用透明工作台与 8+2 接力

打开任意 Issue 详情页（地址类似 `http://localhost:13349/agentrelaydock/issues/<PREFIX-N>`），在标题与时间线之间就是 **`IssueRelayWorkbench`（透明接力工作台）**。

### A. 看懂工作台上的每一块信息（P1 透明控制面）

哪怕不用 `8+2`，只要这个 Issue 跑过任何普通任务（@提及 / 指派 / 重跑），工作台都会亮出：
1. **运行状态 & `workflow_step`**：正在排队 / 运行中 / 已完成 / 失败，以及处于哪个工作流步骤。
2. **连续性标签（`Resumed` vs `Fresh`）**：这是由 Daemon 实际执行完提示词加载后回传的 `task_context_receipt` 真相决定的，不再瞎猜——如果是基于旧 Session 继续思考会显示 `Resumed`，如果清场新开会显示 `Fresh`；万一原会话历史丢失（`session_rollout_missing`）会明确告警。
3. **脱敏 `session_id` + 一键复制**：类似 `abc12345` 或 `sess-9f3a12`（即使底层像 Pi 这类用完整本机路径做 Session ID 的工具，服务端也会自动哈希脱敏成 `sess-<hash6>`，不向浏览器泄露本机用户名与绝对目录）。
4. **相对工作目录 `relative_work_dir` 与分支 `branch_name`**：明确看清它在哪个 Git 分支、哪份相对目录里干活。
5. **随时插话与生命周期干预**：
   - **运行中实时插话（`Steer`）**：在底部输入框输入提示词（比如“先停一下，把迁移号改成 789”），点 **`Steer`**，直接通过 `/supplements` 塞进当前正在跑的轮次里。若刚好撞上这一轮刚结束（返回 `409 task_supplement_turn_ended`），**你写的草稿会自动原封不动保留在输入框里**，并提示可一键转成新评论发给下一个 Run。
   - **停止当前 Run**：点 Stop 图标，二次确认后立即取消，避免继续烧 Token。
   - **结束后重跑二分法**：任务停下后会出现两个按钮——**`Continue session`**（带着刚才所有上下文接着改）和 **`Fresh session`**（代码目录保留，但把 AI 对话记忆彻底清零重来）。
   - **隐私护栏**：如果你访问的是设置了 `restricted` 保护规则的私有项目特定任务，服务端会整段省略敏感路径/会话/工作流元数据。

### B. 发起并掌控一条 `8+2` 跨 AI 接力（P2 状态机）

1. **点 `Start 8+2 Relay`** 展开配置条：
   - 选 **Coder agent**、**Reviewer agent**（系统自动保证两者不是同一机器人）、可选 **Lead agent**（或留空 `No lead` 让所有 B1 都由人定）。
   - 填 **Focused test command**（推荐填只跑受影响模块的命令，例如 `go test ./internal/issuerelay/...`）——前 1～10 轮循环只跑这个，极快！
   - 填 **Full test command**（例如 `make check` 或全量测试命令）——只有当 Reviewer 给出 `VERDICT: APPROVE` 时才会触发它。
   - 点 **`Start relay`**，Issue 立即从 `Coding R1/10 (8+2)` 自动起步。
2. **全自动运转阶段你什么都不用点**：
   - **R1～R8（同会话增量循环）**：Coder 跑完定向测试并总结 → 系统自动通知 Reviewer 审查（续用 Reviewer 会话，省掉重复读老代码的时间）→ 如果 Reviewer 给出 `[A]` 修改项，系统自动把意见和 `[D]` 说明传回 Coder，进入 `R2`、`R3`……
   - **R9（清场全量重审）**：一旦进入第 9 轮评审，界面会亮出高亮提示 **`Round 9 clean full-diff review`**，同时服务端强制设定 `force_fresh_session=true`，洗掉 Reviewer 前 8 轮形成的思维惯性，让它带着“从头审视完整 Diff”的指令做彻底体检。
   - **R10（最后复核）**：如果第 9 轮仍有问题，第 10 轮是最后一次修补复审；若第 10 轮仍不能 `APPROVE`，状态机立即止损进入 `b2_blocked`，防止无限死循环空耗。
3. **B1 与 B2 来临时怎么操作**：
   - **遇到 B1（模块内工程取舍）**：如果你配了 Lead Agent，面板会短暂显示 `Lead deciding`（总控决策中）；Lead 按项目规范选完 A/B 并写出 `RATIONALE` 后自动把决定塞回给 Coder 继续编码，同时把决策沉淀进下方 **Lead Auto-Decisions (B1)** 记录列表。如果你回头看觉得 Lead 选得不对，当状态处于可修订阶段时，点那条记录右侧的 **`Override`**，选另一项或写自定义指令，点 **`Apply Override & Re-run`** 即可人工推翻并直接唤醒 Coder 重写。
   - **遇到 B2（人类红线）**：接力立刻暂停在 **`Waiting on you` (`b2_blocked`)**，Inbox 会收到一条永不被静默的 **`relay_b2_blocked`** 通知；工作台会弹出醒目的红色 **Human Redline Decision Required (B2)** 卡片，列出 Option A / Option B（带 **`Recommended`** 推荐标识）以及自定义指令输入框。点选你的决定后按 **`Approve & Resume`**，Coder 立刻带着你的裁决继续跑下一轮；若确认当前实现已可直接放行，也可直接点 **`Accept & mark approved`** 跳过后续编码直接标记通过。
4. **Pause / Resume 与失败恢复**：
   - 任何活跃阶段可点 **`Pause`** 暂时冻结（记下原本所在阶段）；恢复点 **`Resume`** 回到原阶段并重新派发任务。
   - 遇到无待决 B2 但任务报错阻塞、或因瞬时网络中断导致停摆时，工作区直接提供 **`Resume`**；如需彻底更换搭档机器人或命令，停下后点 **`Reconfigure / Restart`**。

---

## 第四步：多任务并行巡检（P3 看板与决策队列）

当你同时放飞了 5 个 Issue 在跑 `8+2` 时，不需要挨个点进每个 Issue 看进度，直接在工作区 `/issues` 首页掌控全局：

1. **卡片与列表行角标**：凡是开启了接力的 Issue，在看板（Board）和列表（List）上会自动多出一枚紧凑的状态药丸（无接力的普通单保持原样零干扰）：
   - 红框 **`B2 · R4/10`**：卡在人类红线，等你拍板；
   - 蓝框 **`B1 Lead · R2/10`**：Lead 正在代决；
   - 灰框 **`8+2 · R2/10`**：正常编码或评审中；
   - 蓝亮 **`Full test · R8/10`**：已拿 `APPROVE`，正在跑全量终验；
   - 绿框 **`8+2 Approved`**：全量通过，研发闭环已完结。
2. **顶部一键筛选「待我拍板」**：当有任意任务卡在 B2 时，顶部筛选栏会出现 **`B2 Decisions (N)`** 按钮。点一下，**Board / List / Swimlane / Table 全部视图**会瞬间只保留等你批准的任务（甚至重刷页面也能安全恢复不误闪空页）；点 Filter 里的 Reset 或再次点击即可还原。
3. **一屏跨单总览与直接审批（`Relay Overview`）**：点顶部 **`Relay Overview`** 打开全局总览弹窗，顶部是一条紧凑观测栏（run 总数与通过/失败、首轮一次通过率、第 9 轮清场挽救率、B1 人类推翻率、MCP 结构化提交数、累计耗时与 Token/Cost），往下三段一目了然：
   - **等待人类红线（B2 Queue）**：不用切出看板，**直接在这个弹窗里选 Option A/B 或写指令点 `Approve & Resume`** 就能把卡住的 Issue 立刻放行，或点 **`Accept & mark approved`** 直接结束接力并标记通过；
   - **Lead B1 决策审计日志**：集中看一遍总控机器人最近替你做了哪些决定和依据，不满意就在弹窗里直接 **`Override`**；
   - **全部 8+2 任务列表**：点击任意一条的任务编号或标题可直接跳转进入该 Issue 详情工作台；正在跑的任务会在标题旁显示状态与分支名徽标（悬停可看工作目录），不用再翻日志找它落在哪个 worktree。

---

## 第五步：常见卡点与排查速查

| 现象 | 真正原因 | 怎么处理 |
| --- | --- | --- |
| 启动了接力或点重跑，状态一直停在 `queued` 不动 | 本机 `daemon` 未启动，或连着旧库/离线状态 | 终端跑 `make status`；如果 `daemon` 未运行或 commit 过期，运行 `make up C=daemon` |
| 想把 Coder 和 Reviewer 设成同一个 Agent 报错 400 | 服务端强校验禁止同一个 Agent 既当选手又当裁判 | 确保选择两个不同 UUID 的 Agent（Coder ≠ Reviewer ≠ Lead） |
| 界面上看某条已决 B1 记录旁边没有 `Override` 按钮 | 当接力已经推进到 `reviewing`、`full_testing`、`approved` 或 `paused` 时，服务端拒绝中途改历史决定（防竞态 409），前端主动隐藏 | 只有处于 `coding`、`b1_pending`、`b2_blocked` 或 `failed` 阶段才能直接 Override；或 Pause 后按 `Reconfigure / Restart` 重启一轮 |
| 在已有人工指派负责人的单上点 Start Relay，怎么没有把负责人改成 Coder | P2 审查已明确修复并锁定规则：若原单负责人已经是某位人类 `member`，保留其所有权（确保 B2 通知仍能发给他），仅派发接力任务给 Coder | 属于符合预期的所有者保护；如果是无主或原指派为 Agent，则自动把当前负责人更新为 Coder |
| 明明点过 `Continue`，AI 却在卡片顶部显示 `Fresh` 并开头说明“拿不到上轮记忆” | 底层 CLI 的旧会话文件已被清掉或不可恢复（`session_rollout_missing`），系统拒绝静默装作续跑 | 这是透明保护机制：工作目录代码还在，只须注意该轮 AI 没有旧对话内存 |
