import type { WorkspaceRelaySummary } from "@multica/core/types";

export type ReleaseNotesFormat = "changelog" | "pr" | "mr";
export type ReleaseNotesLocale = "zh" | "en";

export interface BuildRelayReleaseNotesOptions {
  format: ReleaseNotesFormat;
  locale: ReleaseNotesLocale | string;
  windowLabel?: string;
}

type ChangeCategory = "features" | "fixes" | "other";

interface GroupedRelays {
  features: WorkspaceRelaySummary[];
  fixes: WorkspaceRelaySummary[];
  other: WorkspaceRelaySummary[];
}

interface RoundStats {
  total: number;
  firstPass: number;
  reworked: number;
  avgRounds: string;
}

const FIX_PREFIX_RE = /^(fix|bugfix|hotfix)(\([^)]*\))?!?:/i;
const FIX_BRANCH_RE = /(^|\/)(fix|bugfix|hotfix)[/-]/i;
const FIX_KEYWORD_RE = /\b(fix|fixes|fixed|bug|hotfix|regression|crash|patch)\b|修复|修补|缺陷|回归|崩溃/i;
const FEAT_PREFIX_RE = /^(feat|feature)(\([^)]*\))?!?:/i;
const FEAT_BRANCH_RE = /(^|\/)(feat|feature)[/-]/i;
const OTHER_PREFIX_RE = /^(docs|chore|refactor|test|perf|ci|style|build)(\([^)]*\))?!?:/i;
const DIFF_STAT_SUMMARY_RE = /\d+\s+files?\s+changed/i;
const ZERO_FAILURE_RE = /\b0\s+(?:fail(?:ed|ures?|s)?|errors?)\b/gi;
const FAILURE_MARKER_RE = /\b(?:fail|failed|failure|errors?|env_blocked)\b|失败|未通过/i;
const MAX_TEST_SUMMARY_LENGTH = 120;

function shortCommitSha(sha: string | null | undefined): string {
  const trimmed = sha?.trim() ?? "";
  return trimmed ? trimmed.slice(0, 7) : "";
}

function collapseWhitespace(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function summarizeDiffStat(diffStat: string | null | undefined): string {
  const raw = diffStat?.trim() ?? "";
  if (!raw) return "";
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0) return "";
  // Prefer git's trailing summary line when full `--stat` output is stored.
  const summaryLine = lines.find((line) => DIFF_STAT_SUMMARY_RE.test(line));
  if (summaryLine) return summaryLine;
  return lines.join("; ");
}

function summarizeTestResult(testSummary: string | null | undefined): string {
  const collapsed = collapseWhitespace(testSummary ?? "");
  if (!collapsed) return "";
  if (collapsed.length <= MAX_TEST_SUMMARY_LENGTH) return collapsed;
  return `${collapsed.slice(0, MAX_TEST_SUMMARY_LENGTH - 1)}…`;
}

function isPassingTestSummary(testSummary: string): boolean {
  if (!testSummary) return false;
  const cleaned = testSummary.replace(ZERO_FAILURE_RE, "");
  return !FAILURE_MARKER_RE.test(cleaned);
}

function classifyRelay(relay: WorkspaceRelaySummary): ChangeCategory {
  const title = relay.issue_title.trim();
  const branch = relay.delivery?.branch?.trim() ?? "";

  if (FIX_PREFIX_RE.test(title) || FIX_BRANCH_RE.test(branch)) {
    return "fixes";
  }
  if (FEAT_PREFIX_RE.test(title) || FEAT_BRANCH_RE.test(branch)) {
    return "features";
  }
  if (FIX_KEYWORD_RE.test(title)) {
    return "fixes";
  }
  if (OTHER_PREFIX_RE.test(title)) {
    return "other";
  }
  return "features";
}

function groupRelays(relays: readonly WorkspaceRelaySummary[]): GroupedRelays {
  const grouped: GroupedRelays = { features: [], fixes: [], other: [] };
  for (const relay of relays) {
    grouped[classifyRelay(relay)].push(relay);
  }
  return grouped;
}

function computeRoundStats(relays: readonly WorkspaceRelaySummary[]): RoundStats {
  const total = relays.length;
  let firstPass = 0;
  let reworked = 0;
  let roundSum = 0;

  for (const relay of relays) {
    roundSum += relay.round;
    if (relay.round > 1) {
      reworked += 1;
    } else {
      firstPass += 1;
    }
  }

  const avg = total > 0 ? (roundSum / total).toFixed(1).replace(/\.0$/, "") : "0";
  return { total, firstPass, reworked, avgRounds: avg };
}

function collectBranches(relays: readonly WorkspaceRelaySummary[]): string[] {
  const seen = new Set<string>();
  const branches: string[] = [];
  for (const relay of relays) {
    const branch = relay.delivery?.branch?.trim() ?? "";
    if (!branch || seen.has(branch)) continue;
    seen.add(branch);
    branches.push(branch);
  }
  return branches;
}

function formatChangelogItem(relay: WorkspaceRelaySummary, isZh: boolean): string {
  const sha = shortCommitSha(relay.delivery?.commit_sha);
  const branch = relay.delivery?.branch?.trim() ?? "";
  const diffStat = summarizeDiffStat(relay.delivery?.diff_stat);
  const testSummary = summarizeTestResult(relay.delivery?.test_summary);

  const parts: string[] = [
    `**${relay.issue_identifier}** ${relay.issue_title} (R${relay.round}/${relay.max_total_rounds})`,
    sha ? `\`${sha}\`` : isZh ? "无提交" : "no-commit",
  ];
  if (branch) parts.push(`\`${branch}\``);
  if (diffStat) parts.push(diffStat);
  if (testSummary) {
    parts.push(isZh ? `测试：${testSummary}` : `Tests: ${testSummary}`);
  }
  return `- ${parts.join(" · ")}`;
}

function formatPrSummaryItem(relay: WorkspaceRelaySummary, isZh: boolean): string {
  const sha = shortCommitSha(relay.delivery?.commit_sha);
  const branch = relay.delivery?.branch?.trim() ?? "";
  const diffStat = summarizeDiffStat(relay.delivery?.diff_stat);

  const parts: string[] = [
    `**${relay.issue_identifier}** ${relay.issue_title} (R${relay.round}/${relay.max_total_rounds})`,
    sha ? `\`${sha}\`` : isZh ? "无提交" : "no-commit",
  ];
  if (branch) parts.push(`\`${branch}\``);
  if (diffStat) parts.push(diffStat);
  return `- ${parts.join(" · ")}`;
}

function buildChangelogMarkdown(
  approved: readonly WorkspaceRelaySummary[],
  isZh: boolean,
  windowLabel: string,
): string {
  const heading = windowLabel
    ? isZh
      ? `# 发版日志（${windowLabel}）`
      : `# Release Notes (${windowLabel})`
    : isZh
      ? "# 发版日志"
      : "# Release Notes";

  if (approved.length === 0) {
    return [
      heading,
      "",
      isZh
        ? "该时间窗口内暂无已通过的接力交付。"
        : "No approved relay deliveries in this window.",
    ].join("\n");
  }

  const stats = computeRoundStats(approved);
  const branches = collectBranches(approved);
  const grouped = groupRelays(approved);
  const lines: string[] = [heading, ""];

  if (isZh) {
    lines.push(
      `已通过交付：**${stats.total}** · 首轮通过：**${stats.firstPass}** · 返工 (R>1)：**${stats.reworked}** · 平均轮次：**${stats.avgRounds}**`,
    );
    if (branches.length > 0) {
      lines.push(`涉及分支：${branches.map((b) => `\`${b}\``).join("、")}`);
    }
  } else {
    lines.push(
      `Approved deliveries: **${stats.total}** · First-pass: **${stats.firstPass}** · Reworked (R>1): **${stats.reworked}** · Avg rounds: **${stats.avgRounds}**`,
    );
    if (branches.length > 0) {
      lines.push(`Branches: ${branches.map((b) => `\`${b}\``).join(", ")}`);
    }
  }

  const sections: Array<{ title: string; items: WorkspaceRelaySummary[] }> = isZh
    ? [
        { title: "## 新功能（Features）", items: grouped.features },
        { title: "## 问题修复（Fixes）", items: grouped.fixes },
        { title: "## 其他变更（Other）", items: grouped.other },
      ]
    : [
        { title: "## Features", items: grouped.features },
        { title: "## Fixes", items: grouped.fixes },
        { title: "## Other Changes", items: grouped.other },
      ];

  for (const section of sections) {
    if (section.items.length === 0) continue;
    lines.push("", section.title);
    for (const relay of section.items) {
      lines.push(formatChangelogItem(relay, isZh));
    }
  }

  return lines.join("\n");
}

function buildPrDescriptionMarkdown(
  approved: readonly WorkspaceRelaySummary[],
  isZh: boolean,
  windowLabel: string,
): string {
  const lines: string[] = [];

  if (approved.length === 0) {
    if (isZh) {
      return [
        "## 变更摘要",
        "",
        "该时间窗口内暂无已通过的接力交付。",
        "",
        "## 验证清单",
        "",
        "- [ ] 该时间窗口内暂无待验证的交付",
      ].join("\n");
    }
    return [
      "## Summary",
      "",
      "No approved relay deliveries in this window.",
      "",
      "## Verification",
      "",
      "- [ ] No deliveries to verify in this window",
    ].join("\n");
  }

  const stats = computeRoundStats(approved);
  const branches = collectBranches(approved);

  lines.push(isZh ? "## 变更摘要" : "## Summary", "");

  const scopeParts: string[] = [];
  if (windowLabel) {
    scopeParts.push(isZh ? `统计窗口：**${windowLabel}**` : `Window: **${windowLabel}**`);
  }
  scopeParts.push(
    isZh ? `已通过交付：**${stats.total}**` : `Approved deliveries: **${stats.total}**`,
  );
  if (branches.length > 0) {
    const branchList = branches.map((b) => `\`${b}\``).join(isZh ? "、" : ", ");
    scopeParts.push(isZh ? `涉及分支：${branchList}` : `Branches: ${branchList}`);
  }
  lines.push(scopeParts.join(" · "), "");

  for (const relay of approved) {
    lines.push(formatPrSummaryItem(relay, isZh));
  }

  lines.push("", isZh ? "## 提交与轮次统计" : "## Commits & Stats", "");
  lines.push(
    isZh
      ? `- 轮次统计：共 ${stats.total} 单 · 首轮通过 ${stats.firstPass} · 返工 (R>1) ${stats.reworked} · 平均 ${stats.avgRounds} 轮`
      : `- Round stats: ${stats.total} approved · ${stats.firstPass} first-pass · ${stats.reworked} reworked (R>1) · avg ${stats.avgRounds} rounds`,
  );

  for (const relay of approved) {
    const sha = shortCommitSha(relay.delivery?.commit_sha);
    const branch = relay.delivery?.branch?.trim() ?? "";
    const diffStat = summarizeDiffStat(relay.delivery?.diff_stat);
    const shaPart = sha ? `\`${sha}\`` : isZh ? "无提交" : "no-commit";
    const meta = branch ? `${relay.issue_identifier}, \`${branch}\`` : relay.issue_identifier;
    const suffix = diffStat
      ? `: ${diffStat}`
      : isZh
        ? "：无变更统计"
        : ": no diff stat";
    lines.push(`- ${shaPart} (${meta})${suffix}`);
  }

  lines.push("", isZh ? "## 验证清单" : "## Verification", "");
  for (const relay of approved) {
    const fullTestSummary = collapseWhitespace(relay.delivery?.test_summary ?? "");
    const testSummary = summarizeTestResult(fullTestSummary);
    const dirtyCount = relay.delivery?.dirty_files?.length ?? 0;

    if (!fullTestSummary) {
      lines.push(
        isZh
          ? `- [ ] **${relay.issue_identifier}** — 未记录测试摘要`
          : `- [ ] **${relay.issue_identifier}** — No test summary recorded`,
      );
    } else if (isPassingTestSummary(fullTestSummary)) {
      lines.push(`- [x] **${relay.issue_identifier}** — ${testSummary}`);
    } else {
      lines.push(`- [ ] **${relay.issue_identifier}** — ${testSummary}`);
    }

    if (dirtyCount > 0) {
      lines.push(
        isZh
          ? `- [ ] **${relay.issue_identifier}** — 存在未提交文件（${dirtyCount} 项）`
          : `- [ ] **${relay.issue_identifier}** — Uncommitted files remaining (${dirtyCount})`,
      );
    }
  }

  return lines.join("\n");
}

function formatMrSummaryItem(relay: WorkspaceRelaySummary, isZh: boolean): string[] {
  const sha = shortCommitSha(relay.delivery?.commit_sha);
  const branch = relay.delivery?.branch?.trim() ?? "";
  const summary = collapseWhitespace(relay.last_summary ?? "");
  const diffStat = summarizeDiffStat(relay.delivery?.diff_stat);

  const parts: string[] = [
    `**${relay.issue_identifier}** ${collapseWhitespace(relay.issue_title)} (R${relay.round}/${relay.max_total_rounds})`,
    sha ? `\`${sha}\`` : isZh ? "无提交" : "no-commit",
  ];
  if (branch) parts.push(`\`${branch}\``);

  const lines = [`  - ${parts.join(" · ")}`];
  if (summary) {
    lines.push(isZh ? `    - 摘要：${summary}` : `    - Summary: ${summary}`);
  }
  if (diffStat) {
    lines.push(isZh ? `    - 变更统计：${diffStat}` : `    - Diff stat: ${diffStat}`);
  }
  return lines;
}

function buildMrDescriptionMarkdown(
  approved: readonly WorkspaceRelaySummary[],
  isZh: boolean,
  windowLabel: string,
): string {
  const lines: string[] = [
    isZh
      ? "### MR 描述（Why / What & How / Impact / Verification）"
      : "### MR Description (Why / What & How / Impact / Verification)",
  ];

  if (windowLabel) {
    lines.push(
      isZh
        ? `统计窗口：**${windowLabel}** · 已通过交付：**${approved.length}**`
        : `Window: **${windowLabel}** · Approved deliveries: **${approved.length}**`,
    );
  }

  if (approved.length === 0) {
    lines.push(
      isZh
        ? "- **Why**：该时间窗口内暂无已通过的接力交付，暂无可描述的变更背景。"
        : "- **Why**: No approved relay deliveries in this window, so there is no change background to describe yet.",
      isZh
        ? "- **What & How**：该时间窗口内暂无已通过的接力交付。"
        : "- **What & How**: No approved relay deliveries in this window.",
      isZh
        ? "- **Impact**：该时间窗口内暂无已通过的接力交付，无涉及分支与变更统计。"
        : "- **Impact**: No approved relay deliveries in this window; no branches or diff stats to report.",
      isZh ? "- **Verification**：" : "- **Verification**:",
      isZh
        ? "  - [ ] 该时间窗口内暂无待验证的交付"
        : "  - [ ] No deliveries to verify in this window",
    );
    return lines.join("\n");
  }

  const stats = computeRoundStats(approved);
  const branches = collectBranches(approved);
  const dirtyRelays = approved.filter(
    (relay) => (relay.delivery?.dirty_files?.length ?? 0) > 0,
  );
  const totalDirty = dirtyRelays.reduce(
    (sum, relay) => sum + (relay.delivery?.dirty_files?.length ?? 0),
    0,
  );
  const issueRefs = approved
    .map((relay) =>
      isZh
        ? `**${relay.issue_identifier}**（${collapseWhitespace(relay.issue_title)}）`
        : `**${relay.issue_identifier}** (${collapseWhitespace(relay.issue_title)})`,
    )
    .join(isZh ? "、" : ", ");

  lines.push(
    isZh
      ? `- **Why**：本批交付涵盖 ${issueRefs}；请补充业务背景、触发原因与目标；若为生产 cherry-pick，注明来源（如 \`Cherry-pick from <short_sha> / test MR !<id>\`）。`
      : `- **Why**: This batch delivers ${issueRefs}; replace with the business background, trigger, and goal; for a production cherry-pick, note the source (e.g. \`Cherry-pick from <short_sha> / test MR !<id>\`).`,
  );

  lines.push(isZh ? "- **What & How**：" : "- **What & How**:");
  for (const relay of approved) {
    lines.push(...formatMrSummaryItem(relay, isZh));
  }

  lines.push(isZh ? "- **Impact**：" : "- **Impact**:");
  lines.push(
    isZh
      ? `  - 涉及分支：${branches.length > 0 ? branches.map((b) => `\`${b}\``).join("、") : "—"}`
      : `  - Branches: ${branches.length > 0 ? branches.map((b) => `\`${b}\``).join(", ") : "—"}`,
  );
  lines.push(
    isZh
      ? `  - 轮次统计：共 ${stats.total} 单 · 首轮通过 ${stats.firstPass} · 返工 (R>1) ${stats.reworked} · 平均 ${stats.avgRounds} 轮`
      : `  - Round stats: ${stats.total} approved · ${stats.firstPass} first-pass · ${stats.reworked} reworked (R>1) · avg ${stats.avgRounds} rounds`,
  );
  for (const relay of approved) {
    const diffStat = summarizeDiffStat(relay.delivery?.diff_stat);
    lines.push(
      isZh
        ? `  - **${relay.issue_identifier}** 变更统计：${diffStat || "无变更统计"}`
        : `  - **${relay.issue_identifier}** Diff stat: ${diffStat || "no diff stat"}`,
    );
  }
  if (totalDirty > 0) {
    const dirtyDetail = dirtyRelays
      .map((relay) => {
        const count = relay.delivery?.dirty_files?.length ?? 0;
        const files = (relay.delivery?.dirty_files ?? []).join(", ");
        return isZh
          ? `**${relay.issue_identifier}**（${count} 项：${files}）`
          : `**${relay.issue_identifier}** (${count} file(s): ${files})`;
      })
      .join(isZh ? "；" : "; ");
    lines.push(
      isZh
        ? `  - 未提交文件警告：共 ${totalDirty} 项未提交（${dirtyDetail}），合并前请清理。`
        : `  - Uncommitted files warning: ${totalDirty} uncommitted file(s) (${dirtyDetail}); clean before merge.`,
    );
  } else {
    lines.push(
      isZh
        ? "  - 可按需补充配置 / DB 迁移 / 接口兼容性与测试关注点。"
        : "  - Add config / DB migration / API compatibility notes and test focus points as needed.",
    );
  }

  lines.push(isZh ? "- **Verification**：" : "- **Verification**:");
  for (const relay of approved) {
    const fullTestSummary = collapseWhitespace(relay.delivery?.test_summary ?? "");
    const testSummary = summarizeTestResult(fullTestSummary);
    if (!fullTestSummary) {
      lines.push(
        isZh
          ? `  - [ ] **${relay.issue_identifier}** — 未记录测试摘要`
          : `  - [ ] **${relay.issue_identifier}** — No test summary recorded`,
      );
    } else {
      lines.push(
        `  - [${isPassingTestSummary(fullTestSummary) ? "x" : " "}] **${relay.issue_identifier}** — ${testSummary}`,
      );
    }
  }
  lines.push(
    totalDirty > 0
      ? isZh
        ? `  - [ ] 工作区存在未提交文件（共 ${totalDirty} 项），合并前请清理`
        : `  - [ ] Uncommitted files remaining (${totalDirty}); clean before merge`
      : isZh
        ? "  - [x] 工作区干净（无未提交文件）"
        : "  - [x] Clean working tree (no uncommitted files)",
  );

  return lines.join("\n");
}

/**
 * Generates clean Markdown release notes (Changelog), a PR description, or a
 * 4-section MR description from approved relay deliveries in the current digest
 * window.
 */
export function buildRelayReleaseNotes(
  relays: readonly WorkspaceRelaySummary[],
  options: BuildRelayReleaseNotesOptions,
): string {
  const approved = relays.filter((relay) => relay.stage === "approved");
  const isZh = options.locale.toLowerCase().startsWith("zh");
  const windowLabel = options.windowLabel?.trim() ?? "";

  if (options.format === "pr") {
    return buildPrDescriptionMarkdown(approved, isZh, windowLabel);
  }
  if (options.format === "mr") {
    return buildMrDescriptionMarkdown(approved, isZh, windowLabel);
  }
  return buildChangelogMarkdown(approved, isZh, windowLabel);
}
