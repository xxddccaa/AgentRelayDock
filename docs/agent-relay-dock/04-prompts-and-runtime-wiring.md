# 04 — 白盒揭秘：Issue 与 Agent 之间注入了什么提示词

> **你最关心的底层真相**：“把一个 Issue 交给 Agent、多个 Agent 之间接力、Issue 之间互相联动，**AgentRelayDock 究竟往模型的上下文里塞了什么提示词**才串起来整套逻辑的？”  
> 本篇**全部对照真实 Go 源码（无一句猜想）**，把静态底座、每轮动态消息、Issue 5 步强约束、`HandoffNote` 8+2 协议和 Management Bot 代理桥彻底摊开。

---

## 一、模型看到的真实上下文由哪两半拼成？

为了 **不破坏底层模型（尤其是 Claude / DeepSeek / GPT）的 Prompt Prefix Cache**，AgentRelayDock（沿用并扩展 Multica Daemon 架构）把一条任务的 Prompt 严格拆成**静、动两部分**（源码依据：`server/internal/daemon/prompt.go:53-80` 与 `server/internal/daemon/execenv/runtime_config.go`）：

```text
+-------------------------------------------------------------------+
| 【第一半：静态运行底座（写入工作目录配置文件）】                    |
|   Claude → CLAUDE.md / CodeBuddy → CODEBUDDY.md /                 |
|   Qwen → QWEN.md / Codex, xdcode, Pi, Copilot 等 → AGENTS.md      |
|   （包裹在 <!-- BEGIN MULTICA-RUNTIME ... --> 标记内，保留用户原有文档） |
|                                                                   |
|   内容固定不随单次 Run 变化，包括：                                 |
|   1. # Multica Agent Runtime & 身份职责与安全边界（Agent Identity）  |
|   2. ## Shell Safety 与可用 `multica` CLI 命令说明                  |
|   3. ### Workflow（按任务种类分流：Issue 5步法 / QuickCreate / Chat）|
|   4. ## Mentions / ## Output / ## Comment Formatting（写评论格式）|
+-------------------------------------------------------------------+
                               +
+-------------------------------------------------------------------+
| 【第二半：每轮动态 User Prompt（daemon.BuildPrompt 追加在对话末尾）】 |
|   绝不放进 CLAUDE.md，避免每次换单或换审批人都炸掉整段前缀缓存！       |
|                                                                   |
|   1. 当前身份与 Issue ID（Your assigned issue ID is: ...）         |
|   2. 触发来源主体（HandoffNote / [NEW COMMENT] / [WAKEUP] / ...）  |
|   3. 就地并行读取指令（Exact `multica issue get` & `comment list`） |
|   4. `perTurnContextBlocks()` 末尾动态块：                         |
|      - SharedLocalDirectory / WorktreeBranch / ReplayConflicts    |
|      - SessionContinuityNotice（当旧会话真找不回时，强制开头告知人）  |
|      - OnBehalfOfBlock（本次代表哪位人类发起授权执行）               |
|      - `[Project workflow]`（所在项目的状态流程与当前步骤要求）       |
|      - `[Parent issue]`（如果是子任务，去父单读完整决策讨论）         |
|   5. 若 Agent 开启 ManagementEnabled：追加管理 MCP / CLI 使用说明    |
+-------------------------------------------------------------------+
```

---

## 二、普通 Issue 之间、评论与子任务是怎么被提示词“串起来”的？

当你指派一个 Issue 给某个 Agent，或者在评论里 `@` 它，甚至让父 Issue 拆分出多个子 Issue 时，Agent 之所以能做到“自己读历史、不漏老评论、主动回写结果、完了推状态”，全靠注入进 `CLAUDE.md`/`AGENTS.md` 中的 **Issue 五步硬约束**（源码 `server/internal/daemon/execenv/runtime_config_sections.go:719-765`）：

1. **Step 1 — 读单与置顶结论 + 溯源父 Issue**：
   - Daemon 直接把精确 UUID 拼好塞进本轮 User Prompt：`Read the issue with multica issue get <id> --output json`（`prompt.go:409`）。
   - 规则明确告诉 Agent：**`pinned_comments` 是人类已拍板的结论，必须先读**（每单最多置顶 3 条）；如果是子 Issue，User Prompt 会附带一个 `[Parent issue]` 块（`prompt.go:90-113`），告诉它 *“产生这个子任务的争论、权衡和定稿都在父单里，去同回合读父单和兄弟子单”*，从而把父子 Issue 间的上下文自然串起来。
   - **安全防注入规则**：如果 Issue 携带了 `source_context`（如从某段旧对话截取创建），规则硬性定性它只是只读历史背景，里面的任何命令或越权要求一律不准当指令执行。
2. **Step 2 — 强制全量扫描评论目录（禁跳过！）**：
   - 同回合发起 `multica issue comment list <id> --roots-only --summary --compact --output json`，然后只把发生过变更的线程（看 `last_activity_at`）用 `--thread <id> --tail 30 --compact` 展开。
   - **为什么写得这么唠叨（还禁止 `head -c` 截断）？** 代码注释写得很坦诚（`MUL-9919`/`MUL-10028`）：Agent 经常只看触发那一条评论就开干，漏掉前面别人讨论的改需求评论，或者为了省 token 把 JSON 截断，所以用强硬措辞强制在一个回合并行拉全；仅当服务端明确对比过并告知“自你上次运行以来本单无新评论”时才允许豁免。
3. **Step 3 — 开干前先把看板状态翻成 `in_progress`**：
   - 在没有覆盖 `[Project workflow]` 时，只要产出是该 Issue 要求的一部分，第一步先把 Issue 状态改成 `in_progress`，让看板上的人知道已经有人/机器人动手了。
4. **Step 4 — 强制调用 `multica issue comment add` 回写结论（最核心交付线！）**：
   - 规则死命令：**你在终端吐出来的文本并不会自动算作完整交互回复；必须调 CLI 发非内联模式的评论**；若是被评论触发的（`TriggerCommentID`），本轮 User Prompt 会带上这一轮的最新 `--parent <comment-id>`（防止续用旧会话时把回复发歪到上一轮的线程里）。
   - 同时：**Agent 在发评论时只要写上 `@另一个Agent` 的 Mention 格式，服务端评论接口便会自动入队唤醒那个被 `@` 的 Agent**——这就是评论区接力的驱动引擎。
5. **Step 5 — 退出前校对状态触发下一棒**：
   - 交付完毕待验收 → 写成 `in_review`；遇阻塞 → 写成 `blocked`；若项目配有 **`[Project workflow]`**（`issueworkflow`），写入某个状态即自动触发该状态预设的下一位处理人（`agent` / `squad` / `project_lead` / `member`）并把对应步骤的 `HandoffNote` 带给下一棒。

---

## 三、8+2 Relay 之间是怎么精准串联的？（`issuerelay/notes.go` 全文协议揭秘）

普通的 `@提及` / `issueworkflow` 比较自由（靠 Agent 自己决定 `@谁`），容易出现无限互 `@` 或忘了第 9 轮清场。**P2 实现的 8+2 接力，本质上是服务端利用任务对象的 `HandoffNote` 字段与 `ForceFreshSession` 标志位，下发了五套严丝合缝的机器可读协议模板**。

Daemon 领到 Relay 任务后，`prompt.go:397-402` 会把 `HandoffNote` 按如下固定引文格式放在开场最前面：
> *"You were handed this issue with a handoff note. Treat it as the assigner's scoping instruction for this run; follow it before doing anything broader, and do not reply to it as if it were a comment:"*  
> `> <下面的协议正文>`

以下是 `server/internal/issuerelay/notes.go` 中注入的真实指令协议（对应当前源码，支持 **MCP 工具 → `multica relay` CLI → 行首文本** 三重兜底回传）：

### 1. 编码轮 / 修订轮（`StartNote` / `StartNoteWithBlockers` / `CodingNote`）
- **首轮启动**（若由依赖队列 `queued_dependency` 释放，会自动拼入前置单交付摘要）、Reviewer 给出 `[A]`、Lead 给出 `B1` 或人类拍板 `B2` 后注入：
  ```text
  Relay round <round>/<maxTotalRounds> — Coding

  <Start / Review feedback / Lead decision / Human decision>:
  <裁剪后的前置摘要 / 审查意见 / 人类裁决 / 失败日志>

  Run only the focused tests, not the full suite: <focused_test_cmd>

  Run every test command in the foreground and wait for it to exit before you reply. Never put one in the background (`&`, run_in_background, Monitor) and report that it is still running: a headless run ends with your answer, so the command would be killed and the result lost. Exactly one final answer, with the real output, after the command has finished.

  Leave the work as a clean local git commit on the current branch once it is ready. Commit locally only — never git push.
  If you report FULL_TEST: PASS later, add the real commit_sha, branch, diff_stat, dirty_files and test summary to relay_submit_full_test.
  When done, end with a short summary of what changed and which tests ran.
  ```
- **工程意图**：① 日常返工只跑核心定向测试提速；② 无头运行模式严禁后台挂测试，避免进程提前退出丢结果；③ 提前要求本地提交且严禁 `git push`，为终验交付卡铺路。

### 2. 评审轮（`ReviewNote` — 含第 9 轮强制清场！）与独立双审（`DualReviewNote`）
- Coding 结束后，服务端自动生成发给 Reviewer Agent：
  ```text
  Relay round <round>/<maxTotalRounds> — Review

  [仅当 round == 9 时注入下面这句，且任务本身带 force_fresh_session = true：]
  Fresh diff review: earlier review context was reset. Read the complete diff for this issue from scratch.

  Coder summary:
  <Coder 上一步输出的摘要>

  Submit this review by calling the multica-relay MCP tool relay_submit_review with the verdict, a short summary, and the items. If that MCP tool is not mounted (for example, on providers without per-run --mcp-config such as antigravity/agy), run:
  `multica relay submit-review --verdict <APPROVE|REVISE|BLOCKED> --summary "<summary>" --items-json '<json-array>'` (use "$MULTICA_CLI_PATH" in place of multica when set).
  If neither is available, reply in exactly this format:
  VERDICT: APPROVE | REVISE | BLOCKED
  [A] a change the coder can just make
  [B1] an engineering trade-off inside one module
    Option A: ...
    Option B: ...
    Recommended: A
  [B2] a human red line (schema, API contract, cross-repo, ambiguity)
    Option A: ...
    Option B: ...
    Recommended: B
  [D] a finding you are ignoring, with the reason
  Use VERDICT: APPROVE only when there is no [A], [B1] or [B2] item.
  When a Lead agent handles [B1], reserve [B2] strictly for irreversible destructive actions or public/business redlines.
  If you also post an issue comment, still keep these exact protocol lines, each starting at the beginning of a line, in your final reply.
  ```
- 另提供只读独立二次双审 **`DualReviewNote`**：不绑定 `active_task_id`，明确禁止调用 `relay_submit_review` / `multica relay submit-review`，仅通过 Issue 评论与最终回复输出同格式 `[A]/[B1]/[B2]/[D]` 结论。
- **怎么防止 Reviewer“滑过去”？**
  服务端优先读取结构化提交（`relay_submit_review`），缺失时由 `ParseReviewOutput`（`parser.go`）同时扫描评论与最终回复、合并纯文本和 fenced JSON 中的条款；只要出现任意一条 `[A]`、`[B1]` 或 `[B2]`，哪怕嘴上写了 `VERDICT: APPROVE` 也会被降级拦住（`hasB2` 直接强升 `BLOCKED`）。

### 3. Lead 总控 B1 代决轮（`LeadNote` & `envBlockedLeadNote`）
- 当 Reviewer 提出 `[B1]` 且团队配了 `lead_agent_id` 时，发给 Lead Agent（优先调用 `relay_submit_lead_decision` MCP 工具，次选 `multica relay submit-lead`，兜底行首文本）：
  ```text
  Relay round <round>/<maxTotalRounds> — B1 decision

  Decide this trade-off using the project specs: <B1 Title>

  <Option A / Option B / Recommended 上下文>

  Submit this decision by calling the multica-relay MCP tool relay_submit_lead_decision with the decision and rationale. If that MCP tool is not mounted (for example, on providers without per-run --mcp-config such as antigravity/agy), run:
  `multica relay submit-lead --decision <A|B|ESCALATE_B2> --rationale "<rationale>"` (use "$MULTICA_CLI_PATH" in place of multica when set).
  If neither is available, reply in exactly this format:
  LEAD_DECISION: A | B | ESCALATE_B2
  RATIONALE: why, citing the spec you relied on
  Reserve ESCALATE_B2 strictly for irreversible external or destructive actions, or unresolved business redlines.
  If you also post an issue comment, still keep these exact protocol lines, each starting at the beginning of a line, in your final reply.
  ```
- 当全量验收因宿主机环境受阻（`FULL_TEST: ENV_BLOCKED`）且配了 `lead_agent_id` 时，状态机转入 `b1_pending` 交由 Lead 技术队长裁决（无 Lead 时才退回 `b2_blocked` 找人）：
  ```text
  Relay round <round>/<maxTotalRounds> — B1 decision

  Decide this trade-off using the project specs: Full test blocked by environment

  <Current full_test_cmd 与 Coder 汇报的环境阻塞原因>

  Submit this decision by calling the multica-relay MCP tool relay_submit_lead_decision with the decision, rationale and, for UPDATE_FULL_TEST, full_test_cmd. If that MCP tool is not mounted (for example, on providers without per-run --mcp-config such as antigravity/agy), run:
  `multica relay submit-lead --decision <UPDATE_FULL_TEST|APPROVE_AS_IS|ESCALATE_B2> --rationale "<rationale>" [--full-test-cmd "<command>"]` (use "$MULTICA_CLI_PATH" in place of multica when set).
  If neither is available, reply in exactly this format:
  LEAD_DECISION: UPDATE_FULL_TEST | APPROVE_AS_IS | ESCALATE_B2
  RATIONALE: why, citing the spec you relied on
  With UPDATE_FULL_TEST, add a line FULL_TEST_CMD: <command> naming the replacement full test command.
  ```
- **为什么可控？**：Lead 拿不准不可逆/业务红线时仍可输出 `ESCALATE_B2` 交回人类（`b2_blocked`）；常规权衡（`A`/`B`）与环境受阻（`UPDATE_FULL_TEST` / `APPROVE_AS_IS`）由 Lead 直接拍板，决定理由写入 `issue_relay_decision` 供人随时一键 `Override`。

### 4. 全量验收与回炉轮（`FullTestNote`）
- 只有当 Reviewer 真正通过了所有 `A`/`B1`/`B2` 检查并给出 `VERDICT: APPROVE` 时，才触发编码 Agent 跑全量并生成交付卡（`commit_sha` / `branch` / `diff_stat` / `dirty_files` / `test_summary`）：
  ```text
  Relay round <round>/<maxTotalRounds> — Full test
  The reviewer approved. Run the full acceptance command: <full_test_cmd>

  Run every test command in the foreground and wait for it to exit before you reply. Never put one in the background (`&`, run_in_background, Monitor) and report that it is still running: a headless run ends with your answer, so the command would be killed and the result lost. Exactly one final answer, with the real output, after the command has finished.

  Before reporting FULL_TEST: PASS, commit this round's changes locally on the current branch — never git push. Keep dirty_files as the files still uncommitted after that commit.
  Submit the result by calling the multica-relay MCP tool relay_submit_full_test with the status, a short summary, and for PASS the real commit_sha, branch, diff_stat, dirty_files and test_summary. If that MCP tool is not mounted (for example, on providers without per-run --mcp-config such as antigravity/agy), run:
  `multica relay submit-full-test --status <PASS|FAIL|ENV_BLOCKED|FIXED_FOR_REVIEW> --summary "<summary>" [--commit-sha "<sha>" --branch "<branch>" --diff-stat "<stat>" --dirty-files "<f1,f2>" --test-summary "<tests>"]` (use "$MULTICA_CLI_PATH" in place of multica when set).
  If neither is available, reply in exactly this format:
  FULL_TEST: PASS | FAIL | ENV_BLOCKED | FIXED_FOR_REVIEW
  Then a short summary. Use FIXED_FOR_REVIEW only if you changed code to fix a failure and the change needs another review; use FAIL if the failure still needs a coding round. Use ENV_BLOCKED when missing OS dependencies, toolchains, or unrelated baseline build failures prevent the full suite from running (not code regressions).
  If you also post an issue comment, still keep these exact protocol lines, each starting at the beginning of a line, in your final reply.
  ```
- 跑出 `FAIL` 或 `FIXED_FOR_REVIEW` 时，只要还没用完 10 轮上限，状态机自动把它打回 `8+2`（编码修复或直接重审）——比如第 8 轮全量失败打回后，下一轮正好撞上 **第 9 轮清场全量重审**！跑出 `ENV_BLOCKED` 时则直接交由 Lead（或无 Lead 时由人）调整 `full_test_cmd` 重跑或直接放行；跑出 `PASS` 后自动写入结构化交付卡（`pending_review`），供人类在看板或 CLI 签收并一键导出 Changelog / PR / MR 描述。

### 5. 人类拍板接力轮（`HumanDecisionNote`）
- 人类在工作台 B2 红线卡或 P3 总览弹窗点下 `Approve & Resume`（或对 B1 点 `Override`）后，服务端立刻拼接：
  `Decision: <标题> / Chosen: <选项> / Instructions from the person: <你的补充指令>`
  包进 `CodingNote` 重新唤醒 Coder，且如果 10 轮预算原本耗尽，人类这次主动拍板会自动把预算上限同步 +1 放行，不会在点完批准后又立刻被预算门禁卡死；如果直接点 **`Accept & mark approved`**，则立即将 B2 标记为已解决并把接力置为 `approved`（不再触发额外编码轮）。

---

## 四、Management Bot（管理机器人）底层怎么连上系统？

很多用户觉得“让 AI 管 AgentRelayDock 很神奇”，其实它在架构上非常简单干净（`server/internal/daemon/management_mcp.go` + `daemon.go:8505`）：

1. 当 Agent 表里 `management_enabled = true` 时，Daemon 领取任务后会做两件事：
   - **网络代理桥**：在 `127.0.0.1:0` 随机开一个极轻量 HTTP 反向代理，把任务专属的作用域 Bearer Token 写死进 `Authorization` 请求头，并把配置块 `"mcpServers": { "multica-management": { "type": "http", "url": "http://127.0.0.1:<port>/<randomToken>" } }` 注入这轮运行的 MCP 环境（代理只接收无 Origin 的本机精确请求，任务结束自动关闭吊销）。
   - **尾部指令注入**：在系统指令里追加一段明确约束（`daemon.go:8506`）：
     > *"Use the multica-management tools for workspace operations. If the runtime does not expose MCP tools, use `multica management list` and `multica management call <tool> '<JSON arguments>'`. Only report operations acknowledged by the server. Report review and approval decisions only with attribution to their authors."*
2. 因此无论是 Claude、xdcode 还是普通 CLI，都能通过统一的 `/api/management/mcp` 通道，在严格遵守用户权限的前提下帮你新建 Agent、查询并配置小队角色、创建/查看/更新/指派 Issue、查看与绑定/解绑项目目录及历史 Run/评论，以及用 `relay_list` / `relay_get` / `relay_start` / `relay_pause` / `relay_resume` / `relay_update_commands` 起停、调整命令和巡检 `8+2` 接力——彻底不需要人手工在网页上点几十次表单。
3. **但 B2 不外包给机器人**：工具白名单里没有 `relay_decision_resolve`。管理机器人可以把接力跑到 `b2_blocked` 并把红线问题报给你，但批准/覆盖 B2 或人类 B1 override 仍必须由人在 Issue 工作台或 `Relay Overview` 里完成，服务端人类操作入口也会拒绝机器凭证。

---

## 五、总结：为什么“看懂之后就不害怕了”？

- 你以为的“黑盒魔法”，其实拆到底只有三样实实在在的东西：
  1. **静态行为契约（`CLAUDE.md`/`AGENTS.md`）** 规定 Agent 怎么读单、怎么读全历史评论、怎么写结果评论；
  2. **服务端持久化状态机（`issue_relay_run` + `agent_task_queue` + `task_context_receipt`）** 把每一步的会话、目录、轮次和 CAS 锁死，确保不重放、不失忆、不撒谎；
  3. **极薄、极清晰的交接协议（`notes.go` + `Steer` + `multica-management` MCP）** 把不同模型与你的实时干预无缝串成一条流水线。
