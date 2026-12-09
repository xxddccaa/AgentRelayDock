import "./env";

import { expect, test } from "@playwright/test";
import pg from "pg";
import { API_BASE } from "./fixtures";
import { createTestApi } from "./helpers";

async function postDaemonTask(
  token: string,
  path: string,
  body: Record<string, unknown>,
): Promise<Response> {
  return fetch(`${API_BASE}${path}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

async function pickAgentOption(
  page: import("@playwright/test").Page,
  container: import("@playwright/test").Locator,
  label: string,
  name: string,
) {
  await container.getByLabel(label).click();
  const listbox = page.getByRole("listbox");
  await expect(listbox).toBeVisible();
  await listbox.getByRole("option", { name }).click();
  await expect(listbox).toBeHidden();
}

async function claimAndCompleteActiveTask(
  db: pg.Client,
  token: string,
  issueId: string,
  output: string,
): Promise<{ taskId: string; forceFreshSession: boolean }> {
  let taskRow: { id: string; status: string; force_fresh_session: boolean } | undefined;
  await expect
    .poll(
      async () => {
        const res = await db.query<{
          id: string;
          status: string;
          force_fresh_session: boolean;
        }>(
          `SELECT q.id, q.status, q.force_fresh_session
           FROM issue_relay_run r
           JOIN agent_task_queue q ON q.id = r.active_task_id
           WHERE r.issue_id = $1`,
          [issueId],
        );
        taskRow = res.rows[0];
        return taskRow?.status ?? "";
      },
      { timeout: 15_000 },
    )
    .toMatch(/^(queued|dispatched|running)$/);

  const taskId = taskRow!.id;
  if (taskRow!.status === "queued") {
    await db.query(
      `UPDATE agent_task_queue
       SET status = 'dispatched', dispatched_at = now()
       WHERE id = $1 AND status = 'queued'`,
      [taskId],
    );
  }
  const startRes = await postDaemonTask(token, `/api/daemon/tasks/${taskId}/start`, {});
  expect(startRes.ok).toBe(true);

  const completeRes = await postDaemonTask(token, `/api/daemon/tasks/${taskId}/complete`, {
    output,
  });
  expect(completeRes.ok).toBe(true);
  return { taskId, forceFreshSession: taskRow!.force_fresh_session };
}

test("8+2 relay full flow: round 9 fresh review, B1 override, B2 human approval, full-test loop-back and pass", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const api = await createTestApi();
  const token = api.getToken()!;
  const db = new pg.Client(process.env.DATABASE_URL);
  await db.connect();

  const suffix = Date.now().toString(36);
  const coderName = `E2ECoder-${suffix}`;
  const reviewerName = `E2EReviewer-${suffix}`;
  const leadName = `E2ELead-${suffix}`;

  let runtimeId: string | undefined;
  const agentIds: string[] = [];

  try {
    const workspace = (await api.getWorkspaces())[0]!;
    const userRes = await db.query<{ id: string }>(
      `SELECT id FROM "user" WHERE email = $1`,
      [api.getEmail()],
    );
    const userId = userRes.rows[0]!.id;

    const rtRes = await db.query<{ id: string }>(
      `INSERT INTO agent_runtime (workspace_id, name, runtime_mode, provider, status, device_info, metadata, owner_id, last_seen_at)
       VALUES ($1, $2, 'cloud', 'claude', 'online', 'E2E 8+2 fixture', '{}'::jsonb, $3, now())
       RETURNING id`,
      [workspace.id, `Relay82Runtime-${suffix}`, userId],
    );
    runtimeId = rtRes.rows[0]!.id;

    for (const name of [coderName, reviewerName, leadName]) {
      const aRes = await db.query<{ id: string }>(
        `INSERT INTO agent (workspace_id, name, description, instructions, runtime_mode, runtime_config, runtime_id, visibility, permission_mode, max_concurrent_tasks, owner_id)
         VALUES ($1, $2, '', '', 'cloud', '{}'::jsonb, $3, 'private', 'private', 1, $4)
         RETURNING id`,
        [workspace.id, name, runtimeId, userId],
      );
      agentIds.push(aRes.rows[0]!.id);
    }

    const issue = await api.createIssue(`Verify P2 8+2 Relay E2E ${suffix}`);

    await page.addInitScript((authToken) => {
      localStorage.setItem("multica_token", authToken!);
      localStorage.setItem("multica:chat:isOpen", "false");
    }, token);
    await page.setViewportSize({ width: 1440, height: 960 });
    await page.goto(`/${workspace.slug}/issues/${issue.identifier}`, {
      waitUntil: "domcontentloaded",
    });

    // 1. Configure and start the 8+2 relay from the slim pre-relay entry bar.
    await page.getByRole("button", { name: "Start 8+2 Relay", exact: true }).click();
    const startForm = page.locator("[data-relay-start-form]");
    await expect(startForm).toBeVisible();

    await pickAgentOption(page, startForm, "Coder agent", coderName);
    await pickAgentOption(page, startForm, "Reviewer agent", reviewerName);
    await pickAgentOption(page, startForm, "Lead agent", leadName);

    await startForm.getByLabel("Focused test command").fill("go test ./internal/issuerelay/...");
    await startForm.getByLabel("Full test command").fill("pnpm check && go test ./...");

    const startResPromise = page.waitForResponse(
      (res) => res.request().method() === "POST" && res.url().endsWith(`/api/issues/${issue.id}/relay`),
    );
    await startForm.getByRole("button", { name: "Start relay", exact: true }).click();
    const startRes = await startResPromise;
    expect(startRes.status()).toBe(200);

    const panel = page.locator("[data-relay-panel]");
    await expect(panel).toBeVisible();
    await expect(panel.locator("[data-relay-stage]")).toHaveAttribute("data-relay-stage", "coding");
    await expect(panel.getByTestId("relay-round-badge")).toHaveText("R1/10 (8+2)");
    await expect(panel.getByRole("button", { name: "Pause", exact: true })).toBeVisible();

    // 2. Round 1 coding completes -> advances to Round 1 reviewing (not fresh session).
    const c1 = await claimAndCompleteActiveTask(db, token, issue.id, "Implemented relay skeleton + focused tests.");
    expect(c1.forceFreshSession).toBe(false);
    await expect(panel.locator("[data-relay-stage]")).toHaveAttribute("data-relay-stage", "reviewing", {
      timeout: 15_000,
    });

    // 3. Reviewer returns a [B1] trade-off -> Lead auto-decides -> Human overrides B1 in UI.
    const r1 = await claimAndCompleteActiveTask(
      db,
      token,
      issue.id,
      "VERDICT: REVISE\n[B1] Helper placement in issuerelay\nOption A: Keep inside parser.go\nOption B: Extract to helpers.go\nRecommended: A",
    );
    expect(r1.forceFreshSession).toBe(false);
    await expect(panel.locator("[data-relay-stage]")).toHaveAttribute("data-relay-stage", "b1_pending", {
      timeout: 15_000,
    });
    await expect(panel.locator("[data-relay-b1-pending]")).toBeVisible();

    await claimAndCompleteActiveTask(
      db,
      token,
      issue.id,
      "LEAD_DECISION: B\nRATIONALE: Keep parser.go focused per file-size limit.",
    );
    await expect(panel.locator("[data-relay-stage]")).toHaveAttribute("data-relay-stage", "coding", {
      timeout: 15_000,
    });
    await expect(panel.getByTestId("relay-round-badge")).toHaveText("R2/10 (8+2)");
    await expect(panel.getByTestId("relay-b1-log")).toContainText("Decided by Lead");

    // Human overrides the Lead B1 decision in UI -> creates overridden state & dispatches coding.
    await panel.getByRole("button", { name: "Override", exact: true }).first().click();
    const overridePanel = panel.locator("[data-relay-b1-override]");
    await expect(overridePanel).toBeVisible();
    await overridePanel.getByRole("button", { name: /A — Keep inside parser\.go/ }).click();
    await overridePanel.getByLabel("Custom decision").fill("Keep co-located in parser.go");
    await overridePanel.getByRole("button", { name: "Apply Override & Re-run", exact: true }).click();

    await expect(panel.getByTestId("relay-b1-log")).toContainText("Decided by Human", { timeout: 15_000 });
    await expect(panel.getByTestId("relay-b1-log")).toContainText("Overridden");

    // 4. Advance to Round 8 -> VERDICT: APPROVE -> full_testing -> FULL_TEST: FAIL loops back into 8+2 (Round 9 coding).
    const activeBeforeR8 = await db.query<{ active_task_id: string }>(
      `SELECT active_task_id FROM issue_relay_run WHERE issue_id = $1`,
      [issue.id],
    );
    expect(activeBeforeR8.rows[0]?.active_task_id).toBeTruthy();
    await db.query(`UPDATE issue_relay_run SET round = 8 WHERE issue_id = $1`, [issue.id]);
    await claimAndCompleteActiveTask(db, token, issue.id, "Ready for round 8 review.");
    await expect(panel.locator("[data-relay-stage]")).toHaveAttribute("data-relay-stage", "reviewing", {
      timeout: 15_000,
    });
    await claimAndCompleteActiveTask(db, token, issue.id, "VERDICT: APPROVE");
    await expect(panel.locator("[data-relay-stage]")).toHaveAttribute("data-relay-stage", "full_testing", {
      timeout: 15_000,
    });

    await claimAndCompleteActiveTask(db, token, issue.id, "FULL_TEST: FAIL\nAssertion failed in handler suite.");
    await expect(panel.locator("[data-relay-stage]")).toHaveAttribute("data-relay-stage", "coding", {
      timeout: 15_000,
    });
    await expect(panel.getByTestId("relay-round-badge")).toHaveText("R9/10 (8+2)");

    // 5. Round 9 coding -> Round 9 clean full-diff review (force_fresh_session = true) -> [B2] human redline -> approve.
    await claimAndCompleteActiveTask(db, token, issue.id, "Fixed assertion and ready for round 9 clean diff review.");
    await expect(panel.locator("[data-relay-stage]")).toHaveAttribute("data-relay-stage", "reviewing", {
      timeout: 15_000,
    });
    await expect(panel.getByTestId("relay-round-badge")).toHaveText("R9/10 (8+2)");
    await expect(panel.locator("[data-relay-fresh]")).toContainText("Round 9 clean full-diff review");

    const r9 = await claimAndCompleteActiveTask(
      db,
      token,
      issue.id,
      "VERDICT: BLOCKED\n[B2] Need extra concurrent index migration\nOption A: Add 789 concurrent index migration\nOption B: Defer index to P3\nRecommended: A",
    );
    expect(r9.forceFreshSession).toBe(true);

    await expect(panel.locator("[data-relay-stage]")).toHaveAttribute("data-relay-stage", "b2_blocked", {
      timeout: 15_000,
    });
    const b2Card = panel.getByTestId("relay-b2-card");
    await expect(b2Card).toBeVisible();
    await expect(b2Card).toContainText("Recommended");

    const inboxRows = await db.query<{ id: string }>(
      `SELECT id FROM inbox_item WHERE issue_id = $1 AND type = 'relay_b2_blocked'`,
      [issue.id],
    );
    expect(inboxRows.rows.length).toBeGreaterThanOrEqual(1);

    await b2Card.getByRole("button", { name: /A — Add 789 concurrent index migration/ }).click();
    await b2Card.getByLabel("Custom decision").fill("Approved concurrent migration");
    await b2Card.getByRole("button", { name: "Approve & Resume", exact: true }).click();

    await expect(b2Card).toBeHidden({ timeout: 15_000 });
    await expect(panel.locator("[data-relay-stage]")).toHaveAttribute("data-relay-stage", "coding");
    await expect(panel.getByTestId("relay-round-badge")).toHaveText("R10/10 (8+2)");

    // 6. Round 10 final fix + review APPROVE -> full_testing PASS -> approved.
    await claimAndCompleteActiveTask(db, token, issue.id, "Added migration per B2 approval.");
    await claimAndCompleteActiveTask(db, token, issue.id, "VERDICT: APPROVE");
    await expect(panel.locator("[data-relay-stage]")).toHaveAttribute("data-relay-stage", "full_testing", {
      timeout: 15_000,
    });

    await claimAndCompleteActiveTask(db, token, issue.id, "FULL_TEST: PASS\nAll unit and E2E suites passed.");
    await expect(panel.locator("[data-relay-stage]")).toHaveAttribute("data-relay-stage", "approved", {
      timeout: 15_000,
    });
  } finally {
    await api.cleanup();
    if (agentIds.length > 0) {
      await db.query(`DELETE FROM agent_task_queue WHERE agent_id = ANY($1::uuid[])`, [agentIds]);
      await db.query(`DELETE FROM agent WHERE id = ANY($1::uuid[])`, [agentIds]);
    }
    if (runtimeId) await db.query(`DELETE FROM agent_runtime WHERE id = $1`, [runtimeId]);
    await db.end();
  }
});
