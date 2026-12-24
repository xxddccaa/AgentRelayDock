import "./env";

import { expect, test } from "@playwright/test";
import pg from "pg";
import { createTestApi } from "./helpers";

const SAMPLE_DIFF_STAT = [
  "scripts/dock-bridge.mjs | 18 +++++++++++++-----",
  "e2e/issue-relay-visualizations.spec.ts | 120 +++++++++++++++++++++++++++",
  "2 files changed, 133 insertions(+), 5 deletions(-)",
].join("\n");

const SAMPLE_DIFF_PREVIEW = [
  "diff --git a/scripts/dock-bridge.mjs b/scripts/dock-bridge.mjs",
  "index 1111111..2222222 100644",
  "--- a/scripts/dock-bridge.mjs",
  "+++ b/scripts/dock-bridge.mjs",
  "@@ -10,3 +10,4 @@",
  " const VERSION = 1;",
  "-const OLD_FLAG = false;",
  "+const NEW_FLAG = true;",
  "+export { NEW_FLAG };",
].join("\n");

interface RelayFixtureContext {
  api: Awaited<ReturnType<typeof createTestApi>>;
  db: pg.Client;
  workspace: { id: string; slug: string };
  userId: string;
  runtimeId: string;
  runtimeName: string;
  agentIds: string[];
  coderId: string;
  reviewerId: string;
  leadId: string;
  trackedIssueIds: string[];
  cleanup: () => Promise<void>;
}

async function createRelayFixtureContext(prefix: string): Promise<RelayFixtureContext> {
  const api = await createTestApi();
  const db = new pg.Client(process.env.DATABASE_URL);
  await db.connect();

  const suffix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const runtimeName = `${prefix}RT-${suffix}`;
  const agentIds: string[] = [];
  const trackedIssueIds: string[] = [];
  let runtimeId: string | undefined;

  const cleanup = async () => {
    try {
      if (trackedIssueIds.length > 0) {
        await db.query(
          `DELETE FROM issue_blocker WHERE issue_id = ANY($1::uuid[]) OR blocker_issue_id = ANY($1::uuid[])`,
          [trackedIssueIds],
        );
        await db.query(
          `DELETE FROM issue_relay_decision WHERE issue_id = ANY($1::uuid[])`,
          [trackedIssueIds],
        );
        await db.query(
          `DELETE FROM issue_relay_run WHERE issue_id = ANY($1::uuid[])`,
          [trackedIssueIds],
        );
      }
      await api.cleanup();
      if (agentIds.length > 0) {
        await db.query(`DELETE FROM agent_task_queue WHERE agent_id = ANY($1::uuid[])`, [agentIds]);
        await db.query(`DELETE FROM agent WHERE id = ANY($1::uuid[])`, [agentIds]);
      }
      if (runtimeId) {
        await db.query(`DELETE FROM agent_runtime WHERE id = $1`, [runtimeId]);
      }
    } finally {
      await db.end();
    }
  };

  try {
    const workspace = (await api.getWorkspaces())[0]!;
    const userRes = await db.query<{ id: string }>(
      `SELECT id FROM "user" WHERE email = $1`,
      [api.getEmail()],
    );
    const userId = userRes.rows[0]!.id;

    const rtRes = await db.query<{ id: string }>(
      `INSERT INTO agent_runtime (workspace_id, name, runtime_mode, provider, status, device_info, metadata, owner_id, last_seen_at)
       VALUES ($1, $2, 'cloud', 'claude', 'online', 'E2E viz fixture', '{}'::jsonb, $3, now())
       RETURNING id`,
      [workspace.id, runtimeName, userId],
    );
    runtimeId = rtRes.rows[0]!.id;

    for (const role of ["Coder", "Reviewer", "Lead"]) {
      const aRes = await db.query<{ id: string }>(
        `INSERT INTO agent (workspace_id, name, description, instructions, runtime_mode, runtime_config, runtime_id, visibility, permission_mode, max_concurrent_tasks, owner_id)
         VALUES ($1, $2, '', '', 'cloud', '{}'::jsonb, $3, 'private', 'private', 1, $4)
         RETURNING id`,
        [workspace.id, `${prefix}${role}-${suffix}`, runtimeId, userId],
      );
      agentIds.push(aRes.rows[0]!.id);
    }

    const [coderId, reviewerId, leadId] = agentIds as [string, string, string];
    return {
      api,
      db,
      workspace,
      userId,
      runtimeId,
      runtimeName,
      agentIds,
      coderId,
      reviewerId,
      leadId,
      trackedIssueIds,
      cleanup,
    };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

test("relay overview renders pipeline DAG, queue, digest, analytics, health panel, and batch delivery sign-off", async ({
  page,
}) => {
  test.setTimeout(90_000);
  const ctx = await createRelayFixtureContext("VizOverview");
  const { api, db, workspace, userId, coderId, reviewerId, leadId, runtimeName, trackedIssueIds } = ctx;

  try {
    const suffix = Date.now().toString(36);
    const issueCoding = await api.createIssue(`Viz Upstream Coding ${suffix}`);
    const issueQueued = await api.createIssue(`Viz Downstream Queued ${suffix}`);
    const issueApprovedA = await api.createIssue(`Viz Approved Delivery A ${suffix}`);
    const issueApprovedB = await api.createIssue(`Viz Approved Delivery B ${suffix}`);
    const issueFailed = await api.createIssue(`Viz Failed Hotspot ${suffix}`);

    trackedIssueIds.push(
      issueCoding.id,
      issueQueued.id,
      issueApprovedA.id,
      issueApprovedB.id,
      issueFailed.id,
    );

    // Real dependency edge: issueCoding -> issueQueued (visible in both DAG and Ordered Queue).
    await db.query(
      `INSERT INTO issue_blocker (workspace_id, issue_id, blocker_issue_id, created_by_type, created_by_id)
       VALUES ($1, $2, $3, 'member', $4)`,
      [workspace.id, issueQueued.id, issueCoding.id, userId],
    );

    await db.query(
      `INSERT INTO issue_relay_run (
         id, workspace_id, issue_id, coder_agent_id, reviewer_agent_id, lead_agent_id,
         stage, round, max_context_rounds, max_total_rounds, last_summary, revision, created_by_user_id
       )
       VALUES (
         gen_random_uuid(), $1, $2, $3, $4, $5,
         'coding', 1, 8, 10, 'Upstream relay running', 1, $6
       )`,
      [workspace.id, issueCoding.id, coderId, reviewerId, leadId, userId],
    );

    await db.query(
      `INSERT INTO issue_relay_run (
         id, workspace_id, issue_id, coder_agent_id, reviewer_agent_id, lead_agent_id,
         stage, round, max_context_rounds, max_total_rounds, blocked_reason, revision, created_by_user_id
       )
       VALUES (
         gen_random_uuid(), $1, $2, $3, $4, $5,
         'queued_dependency', 1, 8, 10, 'Waiting for upstream coding relay', 1, $6
       )`,
      [workspace.id, issueQueued.id, coderId, reviewerId, leadId, userId],
    );

    const deliveryA = {
      commit_sha: "abcdef1234567890abcdef1234567890abcdef12",
      branch: "selfdev/wave6-viz-a",
      diff_stat: SAMPLE_DIFF_STAT,
      diff_preview: SAMPLE_DIFF_PREVIEW,
      dirty_files: [],
      test_summary: "Focused tests passed (2/2)",
    };
    const deliveryB = {
      commit_sha: "1234567890abcdef1234567890abcdef12345678",
      branch: "selfdev/wave6-viz-b",
      diff_stat: "README.md | 4 ++--\n1 file changed, 2 insertions(+), 2 deletions(-)",
      dirty_files: [],
      test_summary: "Docs link check passed",
    };

    await db.query(
      `INSERT INTO issue_relay_run (
         id, workspace_id, issue_id, coder_agent_id, reviewer_agent_id, lead_agent_id,
         stage, round, max_context_rounds, max_total_rounds, last_summary,
         delivery_json, delivery_status, revision, created_by_user_id, updated_at
       )
       VALUES (
         gen_random_uuid(), $1, $2, $3, $4, $5,
         'approved', 1, 8, 10, 'First-pass approved delivery A',
         $6::jsonb, 'pending_review', 1, $7, now()
       )`,
      [workspace.id, issueApprovedA.id, coderId, reviewerId, leadId, JSON.stringify(deliveryA), userId],
    );

    await db.query(
      `INSERT INTO issue_relay_run (
         id, workspace_id, issue_id, coder_agent_id, reviewer_agent_id, lead_agent_id,
         stage, round, max_context_rounds, max_total_rounds, last_summary,
         delivery_json, delivery_status, revision, created_by_user_id, updated_at
       )
       VALUES (
         gen_random_uuid(), $1, $2, $3, $4, $5,
         'approved', 2, 8, 10, 'Reworked approved delivery B',
         $6::jsonb, 'pending_review', 1, $7, now() - interval '1 hour'
       )`,
      [workspace.id, issueApprovedB.id, coderId, reviewerId, leadId, JSON.stringify(deliveryB), userId],
    );

    const failedRunRes = await db.query<{ id: string }>(
      `INSERT INTO issue_relay_run (
         id, workspace_id, issue_id, coder_agent_id, reviewer_agent_id, lead_agent_id,
         stage, round, max_context_rounds, max_total_rounds, blocked_reason, last_summary,
         revision, created_by_user_id, updated_at
       )
       VALUES (
         gen_random_uuid(), $1, $2, $3, $4, $5,
         'failed', 3, 8, 10, 'Full acceptance suite failed', 'Investigate flaky assertion',
         1, $6, now() - interval '30 minutes'
       )
       RETURNING id`,
      [workspace.id, issueFailed.id, coderId, reviewerId, leadId, userId],
    );
    const failedRunId = failedRunRes.rows[0]!.id;

    await db.query(
      `INSERT INTO issue_relay_decision (
         id, relay_run_id, workspace_id, issue_id, round, category, title, context_summary,
         options_json, status, decision_source, chosen_option, resolution_note,
         resolved_by_actor_type, resolved_by_actor_id, resolved_at
       )
       VALUES (
         gen_random_uuid(), $1, $2, $3, 2, 'b1', 'Retry strategy trade-off', 'Scoped to relay helper.',
         $4::jsonb, 'resolved', 'lead_agent', 'A', 'Use bounded backoff.',
         'agent', $5, now()
       )`,
      [
        failedRunId,
        workspace.id,
        issueFailed.id,
        JSON.stringify([
          { id: "A", label: "Bounded backoff", recommended: true },
          { id: "B", label: "Immediate retry", recommended: false },
        ]),
        leadId,
      ],
    );

    await page.addInitScript((token) => {
      localStorage.setItem("multica_token", token!);
      localStorage.setItem("multica:chat:isOpen", "false");
    }, api.getToken());
    await page.setViewportSize({ width: 1440, height: 960 });
    await page.goto(`/${workspace.slug}/issues`, { waitUntil: "domcontentloaded" });

    await expect(page.getByTestId("relay-overview-btn")).toBeVisible({ timeout: 30_000 });
    await page.getByTestId("relay-overview-btn").click();

    // 1. List view: Health panel and metrics tiles render and expand cleanly.
    const healthPanel = page.getByTestId("relay-health-panel");
    await expect(healthPanel).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId("relay-health-runtime-ratio")).toContainText("1/1");
    await page.getByTestId("relay-health-toggle").click();
    await expect(page.getByTestId("relay-health-details")).toBeVisible();
    await expect(page.getByTestId("relay-health-runtimes")).toContainText(runtimeName);
    await expect(page.getByTestId("relay-health-runtimes")).toContainText("claude");
    await expect(page.getByTestId("relay-health-locks")).toBeVisible();

    const metricsPanel = page.getByTestId("relay-overview-metrics");
    await expect(metricsPanel).toBeVisible();
    await expect(metricsPanel.locator('[data-relay-metric="runs"]')).toContainText("5");

    // 2. Pipeline DAG view renders upstream -> downstream dependency columns and standalone runs.
    await page.getByTestId("relay-overview-view-pipeline").click();
    await expect(page.getByTestId("relay-pipeline-graph")).toBeVisible();
    await expect(page.getByTestId("relay-pipeline-dag-section")).toBeVisible();
    await expect(page.getByTestId("relay-pipeline-column-0")).toContainText(issueCoding.identifier);
    await expect(page.getByTestId("relay-pipeline-column-1")).toContainText(issueQueued.identifier);
    await expect(page.getByTestId(`relay-pipeline-downstream-${issueCoding.id}`)).toContainText(
      issueQueued.identifier,
    );
    await expect(page.getByTestId(`relay-pipeline-upstream-${issueQueued.id}`)).toContainText(
      issueCoding.identifier,
    );
    await expect(page.getByTestId("relay-pipeline-standalone-section")).toContainText(
      issueFailed.identifier,
    );

    // 3. Ordered Queue view renders anchored head, queued dependent, and blocker label.
    await page.getByTestId("relay-overview-view-queue").click();
    const queuePanel = page.getByTestId("relay-queue-panel");
    await expect(queuePanel).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId(`relay-queue-item-${issueCoding.id}`)).toBeVisible();
    await expect(page.getByTestId(`relay-queue-head-badge-${issueCoding.id}`)).toBeVisible();
    await expect(page.getByTestId(`relay-queue-item-${issueQueued.id}`)).toContainText(
      `After ${issueCoding.identifier}`,
    );
    await expect(page.getByTestId(`relay-queue-item-${issueFailed.id}`)).toBeVisible();

    // 4. Morning Digest view renders KPI cards, approved deliveries, alerts, and window switching.
    await page.getByTestId("relay-overview-view-digest").click();
    await expect(page.getByTestId("relay-digest-panel")).toBeVisible();
    const digestSummary = page.getByTestId("relay-digest-summary");
    await expect(digestSummary.locator('[data-digest-stat="approved"]')).toContainText("2");
    await expect(digestSummary.locator('[data-digest-stat="pending-delivery"]')).toContainText("2");
    const approvedSection = page.getByTestId("relay-digest-approved-section");
    await expect(approvedSection).toContainText(issueApprovedA.identifier);
    await expect(approvedSection).toContainText("abcdef1");
    await expect(approvedSection).toContainText("selfdev/wave6-viz-a");
    await expect(approvedSection).toContainText(issueApprovedB.identifier);
    await expect(page.getByTestId("relay-digest-alerts-section")).toContainText(
      issueFailed.identifier,
    );
    await page.getByTestId("relay-digest-window-12h").click();
    await expect(page.getByTestId("relay-digest-window-12h")).toHaveAttribute("aria-pressed", "true");
    await expect(approvedSection).toContainText(issueApprovedA.identifier);

    // 5. Analytics view renders KPI ratios, breakdown bars, trend, and rework hotspot.
    await page.getByTestId("relay-overview-view-analytics").click();
    const analyticsPanel = page.getByTestId("relay-analytics-panel");
    await expect(analyticsPanel).toBeVisible({ timeout: 15_000 });
    const analyticsSummary = page.getByTestId("relay-analytics-summary");
    await expect(analyticsSummary.locator('[data-analytics-stat="first-pass-rate"]')).toContainText(
      "50%",
    );
    await expect(analyticsSummary.locator('[data-analytics-stat="failed"]')).toContainText("1");
    await expect(page.getByTestId("relay-analytics-breakdown")).toBeVisible();
    await expect(page.getByTestId("relay-analytics-trend")).toBeVisible();
    await expect(page.getByTestId(`relay-analytics-hotspot-${issueFailed.id}`)).toContainText(
      "B1: 1",
    );

    // 6. Batch "Confirm delivery & mark Done" supports cancel and confirmed bulk sign-off.
    const batchBtn = page.getByTestId("relay-batch-deliver-btn");
    await expect(batchBtn).toBeVisible();
    await expect(batchBtn).toContainText("2");

    await batchBtn.click();
    const confirmDialog = page.getByTestId("relay-batch-deliver-dialog");
    await expect(confirmDialog).toBeVisible();
    await expect(confirmDialog).toContainText(issueApprovedA.identifier);
    await expect(confirmDialog).toContainText(issueApprovedB.identifier);
    await page.getByTestId("relay-batch-deliver-cancel").click();
    await expect(confirmDialog).toBeHidden();
    await expect(batchBtn).toBeVisible();

    await batchBtn.click();
    await expect(confirmDialog).toBeVisible();
    const deliveryARes = page.waitForResponse(
      (res) =>
        res.request().method() === "POST" &&
        res.url().includes(`/api/issues/${issueApprovedA.id}/relay/delivery`),
    );
    const deliveryBRes = page.waitForResponse(
      (res) =>
        res.request().method() === "POST" &&
        res.url().includes(`/api/issues/${issueApprovedB.id}/relay/delivery`),
    );
    await page.getByTestId("relay-batch-deliver-confirm").click();
    expect((await deliveryARes).status()).toBe(200);
    expect((await deliveryBRes).status()).toBe(200);

    await expect(confirmDialog).toBeHidden({ timeout: 15_000 });
    await expect(batchBtn).toBeHidden({ timeout: 15_000 });

    const settledRuns = await db.query<{ issue_id: string; delivery_status: string }>(
      `SELECT issue_id, delivery_status FROM issue_relay_run WHERE issue_id = ANY($1::uuid[])`,
      [[issueApprovedA.id, issueApprovedB.id]],
    );
    expect(settledRuns.rows).toHaveLength(2);
    for (const row of settledRuns.rows) {
      expect(row.delivery_status).toBe("delivered");
    }

    const doneIssues = await db.query<{ id: string; status: string }>(
      `SELECT id, status FROM issue WHERE id = ANY($1::uuid[])`,
      [[issueApprovedA.id, issueApprovedB.id]],
    );
    expect(doneIssues.rows).toHaveLength(2);
    for (const row of doneIssues.rows) {
      expect(row.status).toBe("done");
    }
  } finally {
    await ctx.cleanup();
  }
});

test("issue relay workbench renders delivery card, structured diff stat, and collapsible unified diff", async ({
  page,
}) => {
  test.setTimeout(90_000);
  const ctx = await createRelayFixtureContext("VizWorkbench");
  const { api, db, workspace, userId, coderId, reviewerId, leadId, trackedIssueIds } = ctx;

  try {
    const issue = await api.createIssue(`Viz Delivery Workbench ${Date.now().toString(36)}`);
    trackedIssueIds.push(issue.id);

    const delivery = {
      commit_sha: "abcdef1234567890abcdef1234567890abcdef12",
      branch: "selfdev/wave6-viz-workbench",
      diff_stat: SAMPLE_DIFF_STAT,
      diff_preview: SAMPLE_DIFF_PREVIEW,
      dirty_files: [],
      test_summary: "Focused tests passed (100%)",
    };

    await db.query(
      `INSERT INTO issue_relay_run (
         id, workspace_id, issue_id, coder_agent_id, reviewer_agent_id, lead_agent_id,
         stage, round, max_context_rounds, max_total_rounds, last_summary,
         delivery_json, delivery_status, revision, created_by_user_id
       )
       VALUES (
         gen_random_uuid(), $1, $2, $3, $4, $5,
         'approved', 1, 8, 10, 'Delivery ready for review',
         $6::jsonb, 'pending_review', 1, $7
       )`,
      [workspace.id, issue.id, coderId, reviewerId, leadId, JSON.stringify(delivery), userId],
    );

    await page.addInitScript((token) => {
      localStorage.setItem("multica_token", token!);
      localStorage.setItem("multica:chat:isOpen", "false");
    }, api.getToken());
    await page.setViewportSize({ width: 1440, height: 960 });
    await page.goto(`/${workspace.slug}/issues/${issue.identifier}`, { waitUntil: "domcontentloaded" });

    const card = page.getByTestId("relay-delivery-card");
    await expect(card).toBeVisible({ timeout: 30_000 });
    await expect(card).toHaveAttribute("data-relay-delivery-status", "pending_review");
    await expect(card).toContainText("selfdev/wave6-viz-workbench");
    await expect(card).toContainText("abcdef1");
    await expect(page.getByTestId("relay-delivery-tests")).toContainText(
      "Focused tests passed (100%)",
    );

    // Structured diff stat renders parsed file list and toggles to raw output.
    const diffStat = card.locator("[data-relay-diff-structured]");
    await expect(diffStat).toBeVisible();
    await expect(diffStat).toContainText("2 files changed");
    await expect(diffStat).toContainText("+133");
    await expect(diffStat).toContainText("-5");
    const fileItems = diffStat.locator("[data-relay-diff-file]");
    await expect(fileItems).toHaveCount(2);
    await expect(fileItems.nth(0)).toContainText("scripts/dock-bridge.mjs");
    await expect(fileItems.nth(1)).toContainText("e2e/issue-relay-visualizations.spec.ts");

    await diffStat.locator("[data-relay-diff-mode-toggle]").click();
    await expect(card.getByTestId("relay-delivery-diff")).toContainText(
      "2 files changed, 133 insertions(+), 5 deletions(-)",
    );
    await diffStat.locator("[data-relay-diff-mode-toggle]").click();
    await expect(diffStat.locator("[data-relay-diff-list]")).toBeVisible();

    // Collapsible unified diff preview starts collapsed, expands with syntax-kind rows, and collapses.
    const preview = card.locator("[data-relay-diff-preview]");
    const toggle = preview.locator("[data-relay-diff-preview-toggle]");
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await expect(page.getByTestId("relay-delivery-diff-preview")).toBeHidden();

    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    const diffView = page.getByTestId("relay-delivery-diff-preview");
    await expect(diffView).toBeVisible();
    await expect(diffView.locator('[data-diff-line="header"]').first()).toContainText(
      "diff --git a/scripts/dock-bridge.mjs b/scripts/dock-bridge.mjs",
    );
    await expect(diffView.locator('[data-diff-line="hunk"]')).toContainText("@@ -10,3 +10,4 @@");
    await expect(diffView.locator('[data-diff-line="del"]')).toContainText("-const OLD_FLAG = false;");
    await expect(diffView.locator('[data-diff-line="add"]').first()).toContainText(
      "+const NEW_FLAG = true;",
    );
    await expect(diffView.locator('[data-diff-line="context"]')).toContainText("const VERSION = 1;");

    await preview.locator("[data-relay-diff-preview-collapse]").click();
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await expect(diffView).toBeHidden();
  } finally {
    await ctx.cleanup();
  }
});
