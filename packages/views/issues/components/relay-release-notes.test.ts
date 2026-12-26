// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { RelayDelivery, WorkspaceRelaySummary } from "@multica/core/types";
import { buildRelayReleaseNotes } from "./relay-release-notes";

function makeDelivery(overrides: Partial<RelayDelivery> = {}): RelayDelivery {
  return {
    status: "pending_review",
    branch: "selfdev/wave6-workbench",
    commit_sha: "abcdef1234567890abcdef1234567890abcdef12",
    diff_stat: "3 files changed, 120 insertions(+), 15 deletions(-)",
    dirty_files: [],
    test_summary: "PASS (12 tests passed, 0 failed)",
    note: null,
    delivered_by_user_id: null,
    delivered_at: null,
    ...overrides,
  };
}

function makeRelay(overrides: Partial<WorkspaceRelaySummary>): WorkspaceRelaySummary {
  return {
    id: "run-1",
    issue_id: "issue-1",
    coder_agent_id: "agent-1",
    reviewer_agent_id: "agent-2",
    lead_agent_id: "agent-3",
    stage: "approved",
    round: 1,
    max_context_rounds: 8,
    max_total_rounds: 10,
    focused_test_cmd: null,
    full_test_cmd: null,
    active_task_id: null,
    pending_handoff_note: null,
    last_summary: null,
    blocked_reason: null,
    paused_from_stage: null,
    revision: 1,
    created_by_user_id: "user-1",
    created_at: "2026-12-24T00:00:00Z",
    updated_at: "2026-12-24T20:00:00Z",
    force_fresh_session: false,
    can_resume: false,
    waiting_on_blockers: [],
    delivery: makeDelivery(),
    issue_identifier: "AGEN-1",
    issue_title: "Sample relay",
    issue_status: "in_review",
    pending_b2_count: 0,
    pending_b2_decision: null,
    b1_decisions: [],
    ...overrides,
  };
}

describe("buildRelayReleaseNotes", () => {
  const sampleRelays: WorkspaceRelaySummary[] = [
    makeRelay({
      id: "r-feat",
      issue_id: "i-1",
      issue_identifier: "AGEN-39",
      issue_title: "feat(relay): add release notes generator",
      round: 2,
      delivery: makeDelivery({
        branch: "selfdev/wave6-workbench",
        commit_sha: "1111111aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        diff_stat:
          " relay-release-notes.ts | 180 ++++++++++++++++++\n 2 files changed, 180 insertions(+)",
        test_summary: "PASS (10 tests)",
      }),
    }),
    makeRelay({
      id: "r-fix",
      issue_id: "i-2",
      issue_identifier: "AGEN-40",
      issue_title: "修复晨报复制按钮异常",
      round: 1,
      delivery: makeDelivery({
        branch: "fix/digest-copy",
        commit_sha: "2222222bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        diff_stat: "1 file changed, 8 insertions(+), 2 deletions(-)",
        test_summary: "PASS (6 tests, 0 failed)",
      }),
    }),
    makeRelay({
      id: "r-docs",
      issue_id: "i-3",
      issue_identifier: "AGEN-41",
      issue_title: "docs: update workflow notes",
      round: 3,
      delivery: makeDelivery({
        branch: "selfdev/wave6-workbench",
        commit_sha: "3333333ccccccccccccccccccccccccccccccccc",
        diff_stat: "1 file changed, 12 insertions(+)",
        test_summary: "",
      }),
    }),
    makeRelay({
      id: "r-coding",
      issue_id: "i-4",
      issue_identifier: "AGEN-42",
      issue_title: "Still coding item",
      stage: "coding",
      round: 1,
      delivery: null,
    }),
  ];

  it("builds English changelog grouped into Features, Fixes, and Other Changes while skipping non-approved relays", () => {
    const md = buildRelayReleaseNotes(sampleRelays, {
      format: "changelog",
      locale: "en",
      windowLabel: "Last 24h",
    });

    expect(md).toContain("# Release Notes (Last 24h)");
    expect(md).toContain(
      "Approved deliveries: **3** · First-pass: **1** · Reworked (R>1): **2** · Avg rounds: **2**",
    );
    expect(md).toContain("Branches: `selfdev/wave6-workbench`, `fix/digest-copy`");
    expect(md).toContain("## Features");
    expect(md).toContain("## Fixes");
    expect(md).toContain("## Other Changes");
    expect(md).toContain("`1111111`");
    expect(md).toContain("2 files changed, 180 insertions(+)");
    expect(md).toContain("Tests: PASS (10 tests)");
    expect(md).toContain("AGEN-40");
    expect(md).toContain("AGEN-41");
    expect(md).not.toContain("AGEN-42");
    expect(md).not.toContain("relay-release-notes.ts |");

    // Ensure Features appears before Fixes and AGEN-40 is placed under Fixes.
    const featuresIdx = md.indexOf("## Features");
    const fixesIdx = md.indexOf("## Fixes");
    const otherIdx = md.indexOf("## Other Changes");
    expect(featuresIdx).toBeLessThan(fixesIdx);
    expect(fixesIdx).toBeLessThan(otherIdx);
    expect(md.slice(fixesIdx, otherIdx)).toContain("AGEN-40");
    expect(md.slice(otherIdx)).toContain("AGEN-41");
  });

  it("builds Chinese changelog with localized headings and stats", () => {
    const md = buildRelayReleaseNotes(sampleRelays, {
      format: "changelog",
      locale: "zh",
      windowLabel: "近 24 小时",
    });

    expect(md).toContain("# 发版日志（近 24 小时）");
    expect(md).toContain("已通过交付：**3** · 首轮通过：**1** · 返工 (R>1)：**2** · 平均轮次：**2**");
    expect(md).toContain("涉及分支：`selfdev/wave6-workbench`、`fix/digest-copy`");
    expect(md).toContain("## 新功能（Features）");
    expect(md).toContain("## 问题修复（Fixes）");
    expect(md).toContain("## 其他变更（Other）");
    expect(md).toContain("测试：PASS (10 tests)");
  });

  it("builds English PR description with summary, commit stats, and verification checklist", () => {
    const relays = [
      ...sampleRelays.slice(0, 3),
      makeRelay({
        id: "r-dirty",
        issue_id: "i-5",
        issue_identifier: "AGEN-43",
        issue_title: "fix/branch-heuristic",
        round: 1,
        delivery: makeDelivery({
          branch: "fix/branch-heuristic",
          commit_sha: "",
          diff_stat: "",
          test_summary: "FULL_TEST: ENV_BLOCKED",
          dirty_files: ["tmp.log", "notes.txt"],
        }),
      }),
    ];

    const md = buildRelayReleaseNotes(relays, {
      format: "pr",
      locale: "en",
      windowLabel: "Last 7d",
    });

    expect(md).toContain("## Summary");
    expect(md).toContain("Window: **Last 7d** · Approved deliveries: **4**");
    expect(md).toContain("## Commits & Stats");
    expect(md).toContain("avg 1.8 rounds");
    expect(md).toContain("no-commit");
    expect(md).toContain("no diff stat");
    expect(md).toContain("## Verification");
    expect(md).toContain("- [x] **AGEN-39** — PASS (10 tests)");
    // "0 failed" must still be treated as passing.
    expect(md).toContain("- [x] **AGEN-40** — PASS (6 tests, 0 failed)");
    // Missing or blocked test summaries stay unchecked.
    expect(md).toContain("- [ ] **AGEN-41** — No test summary recorded");
    expect(md).toContain("- [ ] **AGEN-43** — FULL_TEST: ENV_BLOCKED");
    expect(md).toContain("- [ ] **AGEN-43** — Uncommitted files remaining (2)");
  });

  it("builds Chinese PR description with localized sections and empty-state handling", () => {
    const emptyMd = buildRelayReleaseNotes([], {
      format: "pr",
      locale: "zh",
      windowLabel: "近 12 小时",
    });
    expect(emptyMd).toContain("## 变更摘要");
    expect(emptyMd).toContain("该时间窗口内暂无已通过的接力交付。");
    expect(emptyMd).toContain("## 验证清单");
    expect(emptyMd).toContain("- [ ] 该时间窗口内暂无待验证的交付");

    const emptyChangelog = buildRelayReleaseNotes([], {
      format: "changelog",
      locale: "en",
    });
    expect(emptyChangelog).toContain("# Release Notes");
    expect(emptyChangelog).toContain("No approved relay deliveries in this window.");
  });

  it("classifies branch-based fix relays and handles missing delivery cards gracefully", () => {
    const md = buildRelayReleaseNotes(
      [
        makeRelay({
          id: "r-branch-fix",
          issue_identifier: "AGEN-50",
          issue_title: "Adjust retry backoff",
          delivery: makeDelivery({ branch: "bugfix/retry-backoff" }),
        }),
        makeRelay({
          id: "r-no-delivery",
          issue_identifier: "AGEN-51",
          issue_title: "Ship summary view",
          delivery: null,
        }),
      ],
      { format: "changelog", locale: "zh", windowLabel: "全部" },
    );

    const fixesSection = md.slice(md.indexOf("## 问题修复（Fixes）"));
    expect(fixesSection).toContain("AGEN-50");
    expect(md).toContain("无提交");
  });

  it("checks full untruncated test_summary and distinguishes 0 errors from error failures", () => {
    const longPrefix = `PASS ${"suite-step ".repeat(14)}`;
    expect(longPrefix.length).toBeGreaterThan(120);

    const md = buildRelayReleaseNotes(
      [
        makeRelay({
          id: "r-long-env-blocked",
          issue_identifier: "AGEN-60",
          issue_title: "Long summary with trailing ENV_BLOCKED",
          delivery: makeDelivery({
            test_summary: `${longPrefix}FULL_TEST: ENV_BLOCKED`,
          }),
        }),
        makeRelay({
          id: "r-long-failed",
          issue_identifier: "AGEN-61",
          issue_title: "Long summary with trailing failed count",
          delivery: makeDelivery({
            test_summary: `${longPrefix}2 failed`,
          }),
        }),
        makeRelay({
          id: "r-zero-errors",
          issue_identifier: "AGEN-62",
          issue_title: "Clean run with zero errors",
          delivery: makeDelivery({
            test_summary: "PASS (18 tests, 0 failed, 0 errors)",
          }),
        }),
        makeRelay({
          id: "r-one-error",
          issue_identifier: "AGEN-63",
          issue_title: "Run with one error",
          delivery: makeDelivery({
            test_summary: "PASS (12 tests, 1 error)",
          }),
        }),
        makeRelay({
          id: "r-error-prefix",
          issue_identifier: "AGEN-64",
          issue_title: "Run with ERROR prefix",
          delivery: makeDelivery({
            test_summary: "ERROR: suite crashed",
          }),
        }),
      ],
      { format: "pr", locale: "en", windowLabel: "Last 24h" },
    );

    expect(md).toContain("- [ ] **AGEN-60** — PASS suite-step");
    expect(md).toContain("…");
    expect(md).toContain("- [ ] **AGEN-61** — PASS suite-step");
    expect(md).toContain("- [x] **AGEN-62** — PASS (18 tests, 0 failed, 0 errors)");
    expect(md).toContain("- [ ] **AGEN-63** — PASS (12 tests, 1 error)");
    expect(md).toContain("- [ ] **AGEN-64** — ERROR: suite crashed");
  });

  it("builds English MR description with Why / What & How / Impact / Verification sections", () => {
    const relays = [
      ...sampleRelays.slice(0, 3).map((relay, index) =>
        index === 0
          ? { ...relay, last_summary: "Implemented   release notes\nwith digest output" }
          : relay,
      ),
      makeRelay({
        id: "r-dirty-mr",
        issue_id: "i-5",
        issue_identifier: "AGEN-43",
        issue_title: "fix/branch-heuristic",
        round: 1,
        last_summary: "Follow-up cleanup",
        delivery: makeDelivery({
          branch: "fix/branch-heuristic",
          commit_sha: "",
          diff_stat: "",
          test_summary: "FULL_TEST: ENV_BLOCKED",
          dirty_files: ["tmp.log", "notes.txt"],
        }),
      }),
    ];

    const md = buildRelayReleaseNotes(relays, {
      format: "mr",
      locale: "en",
      windowLabel: "Last 7d",
    });

    expect(md).toContain("### MR Description (Why / What & How / Impact / Verification)");
    expect(md).toContain("Window: **Last 7d** · Approved deliveries: **4**");
    expect(md).toContain(
      "- **Why**: This batch delivers **AGEN-39** (feat(relay): add release notes generator), **AGEN-40** (修复晨报复制按钮异常), **AGEN-41** (docs: update workflow notes), **AGEN-43** (fix/branch-heuristic);",
    );
    expect(md).toContain("Cherry-pick from <short_sha> / test MR !<id>");
    expect(md).toContain("- **What & How**:");
    expect(md).toContain(
      "  - **AGEN-39** feat(relay): add release notes generator (R2/10) · `1111111` · `selfdev/wave6-workbench`",
    );
    expect(md).toContain("    - Summary: Implemented release notes with digest output");
    expect(md).toContain("    - Diff stat: 2 files changed, 180 insertions(+)");
    expect(md).toContain(
      "  - **AGEN-43** fix/branch-heuristic (R1/10) · no-commit · `fix/branch-heuristic`",
    );
    expect(md).toContain("- **Impact**:");
    expect(md).toContain(
      "  - Branches: `selfdev/wave6-workbench`, `fix/digest-copy`, `fix/branch-heuristic`",
    );
    expect(md).toContain(
      "  - Round stats: 4 approved · 2 first-pass · 2 reworked (R>1) · avg 1.8 rounds",
    );
    expect(md).toContain("  - **AGEN-43** Diff stat: no diff stat");
    expect(md).toContain(
      "  - Uncommitted files warning: 2 uncommitted file(s) (**AGEN-43** (2 file(s): tmp.log, notes.txt)); clean before merge.",
    );
    expect(md).toContain("- **Verification**:");
    expect(md).toContain("  - [x] **AGEN-39** — PASS (10 tests)");
    expect(md).toContain("  - [x] **AGEN-40** — PASS (6 tests, 0 failed)");
    expect(md).toContain("  - [ ] **AGEN-41** — No test summary recorded");
    expect(md).toContain("  - [ ] **AGEN-43** — FULL_TEST: ENV_BLOCKED");
    expect(md).toContain("  - [ ] Uncommitted files remaining (2); clean before merge");
    expect(md).not.toContain("AGEN-42");
  });

  it("builds Chinese MR description with clean-tree guidance and localized headings", () => {
    const md = buildRelayReleaseNotes(sampleRelays.slice(0, 2), {
      format: "mr",
      locale: "zh",
      windowLabel: "近 24 小时",
    });

    expect(md).toContain("### MR 描述（Why / What & How / Impact / Verification）");
    expect(md).toContain("统计窗口：**近 24 小时** · 已通过交付：**2**");
    expect(md).toContain(
      "- **Why**：本批交付涵盖 **AGEN-39**（feat(relay): add release notes generator）、**AGEN-40**（修复晨报复制按钮异常）；",
    );
    expect(md).toContain(
      "  - **AGEN-40** 修复晨报复制按钮异常 (R1/10) · `2222222` · `fix/digest-copy`",
    );
    expect(md).toContain("- **Impact**：");
    expect(md).toContain("  - 可按需补充配置 / DB 迁移 / 接口兼容性与测试关注点。");
    expect(md).toContain("  - [x] **AGEN-39** — PASS (10 tests)");
    expect(md).toContain("  - [x] **AGEN-40** — PASS (6 tests, 0 failed)");
    expect(md).toContain("  - [x] 工作区干净（无未提交文件）");
    expect(md).not.toContain("AGEN-42");
  });

  it("builds empty MR description placeholders in both locales", () => {
    const zh = buildRelayReleaseNotes([], {
      format: "mr",
      locale: "zh",
      windowLabel: "近 12 小时",
    });
    expect(zh).toContain("### MR 描述（Why / What & How / Impact / Verification）");
    expect(zh).toContain("统计窗口：**近 12 小时** · 已通过交付：**0**");
    expect(zh).toContain("- **Why**：该时间窗口内暂无已通过的接力交付");
    expect(zh).toContain("- **What & How**：该时间窗口内暂无已通过的接力交付。");
    expect(zh).toContain("- **Impact**：该时间窗口内暂无已通过的接力交付");
    expect(zh).toContain("  - [ ] 该时间窗口内暂无待验证的交付");

    const en = buildRelayReleaseNotes([], {
      format: "mr",
      locale: "en",
      windowLabel: "Last 12h",
    });
    expect(en).toContain("### MR Description (Why / What & How / Impact / Verification)");
    expect(en).toContain("Window: **Last 12h** · Approved deliveries: **0**");
    expect(en).toContain("- **Why**: No approved relay deliveries in this window");
    expect(en).toContain("  - [ ] No deliveries to verify in this window");
  });

  it("checks full untruncated test_summary in MR verification and keeps failures unchecked", () => {
    const longPrefix = `PASS ${"suite-step ".repeat(14)}`;
    expect(longPrefix.length).toBeGreaterThan(120);

    const md = buildRelayReleaseNotes(
      [
        makeRelay({
          id: "r-mr-long-env-blocked",
          issue_identifier: "AGEN-60",
          issue_title: "Long summary with trailing ENV_BLOCKED",
          delivery: makeDelivery({
            test_summary: `${longPrefix}FULL_TEST: ENV_BLOCKED`,
          }),
        }),
        makeRelay({
          id: "r-mr-long-failed",
          issue_identifier: "AGEN-61",
          issue_title: "Long summary with trailing failed count",
          delivery: makeDelivery({
            test_summary: `${longPrefix}2 failed`,
          }),
        }),
        makeRelay({
          id: "r-mr-zero-errors",
          issue_identifier: "AGEN-62",
          issue_title: "Clean run with zero errors",
          delivery: makeDelivery({
            test_summary: "PASS (18 tests, 0 failed, 0 errors)",
          }),
        }),
        makeRelay({
          id: "r-mr-one-error",
          issue_identifier: "AGEN-63",
          issue_title: "Run with one error",
          delivery: makeDelivery({
            test_summary: "PASS (12 tests, 1 error)",
          }),
        }),
        makeRelay({
          id: "r-mr-error-prefix",
          issue_identifier: "AGEN-64",
          issue_title: "Run with ERROR prefix",
          delivery: makeDelivery({
            test_summary: "ERROR: suite crashed",
          }),
        }),
      ],
      { format: "mr", locale: "en", windowLabel: "Last 24h" },
    );

    expect(md).toContain("  - [ ] **AGEN-60** — PASS suite-step");
    expect(md).toContain("…");
    expect(md).toContain("  - [ ] **AGEN-61** — PASS suite-step");
    expect(md).toContain("  - [x] **AGEN-62** — PASS (18 tests, 0 failed, 0 errors)");
    expect(md).toContain("  - [ ] **AGEN-63** — PASS (12 tests, 1 error)");
    expect(md).toContain("  - [ ] **AGEN-64** — ERROR: suite crashed");
  });
});
