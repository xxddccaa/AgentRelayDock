import "./env";

import { expect, test } from "@playwright/test";
import pg from "pg";
import { createTestApi } from "./helpers";

test("workspace board, B2 filter, and relay overview dialog handle B2 approvals and B1 audit", async ({
  page,
}) => {
  test.setTimeout(90_000);
  const api = await createTestApi();
  const token = api.getToken()!;
  const db = new pg.Client(process.env.DATABASE_URL);
  await db.connect();

  const suffix = Date.now().toString(36);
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
       VALUES ($1, $2, 'cloud', 'claude', 'online', 'E2E P3 fixture', '{}'::jsonb, $3, now())
       RETURNING id`,
      [workspace.id, `BoardRelayRT-${suffix}`, userId],
    );
    runtimeId = rtRes.rows[0]!.id;

    for (const name of [`BoardCoder-${suffix}`, `BoardReviewer-${suffix}`, `BoardLead-${suffix}`]) {
      const aRes = await db.query<{ id: string }>(
        `INSERT INTO agent (workspace_id, name, description, instructions, runtime_mode, runtime_config, runtime_id, visibility, permission_mode, max_concurrent_tasks, owner_id)
         VALUES ($1, $2, '', '', 'cloud', '{}'::jsonb, $3, 'private', 'private', 1, $4)
         RETURNING id`,
        [workspace.id, name, runtimeId, userId],
      );
      agentIds.push(aRes.rows[0]!.id);
    }
    const [coderId, reviewerId, leadId] = agentIds as [string, string, string];

    const blockedTitle = `Board B2 Blocked ${suffix}`;
    const activeTitle = `Board Active Relay ${suffix}`;
    const plainTitle = `Board Plain Issue ${suffix}`;

    const issueBlocked = await api.createIssue(blockedTitle);
    const issueActive = await api.createIssue(activeTitle);
    await api.createIssue(plainTitle);

    const blockedRunRes = await db.query<{ id: string }>(
      `INSERT INTO issue_relay_run (
         id, workspace_id, issue_id, coder_agent_id, reviewer_agent_id, lead_agent_id,
         stage, round, max_context_rounds, max_total_rounds, blocked_reason, last_summary,
         revision, created_by_user_id
       )
       VALUES (
         gen_random_uuid(), $1, $2, $3, $4, $5,
         'b2_blocked', 4, 8, 10, 'Schema migration needs approval', 'Waiting on DDL sign-off',
         1, $6
       )
       RETURNING id`,
      [workspace.id, issueBlocked.id, coderId, reviewerId, leadId, userId],
    );
    const blockedRunId = blockedRunRes.rows[0]!.id;

    await db.query(
      `INSERT INTO issue_relay_decision (
         id, relay_run_id, workspace_id, issue_id, round, category, title, context_summary,
         options_json, status
       )
       VALUES (
         gen_random_uuid(), $1, $2, $3, 4, 'b2', 'Approve concurrent migration 789', 'Adds index on workspace_id safely.',
         $4::jsonb, 'pending'
       )`,
      [
        blockedRunId,
        workspace.id,
        issueBlocked.id,
        JSON.stringify([
          { id: "A", label: "Add 789 concurrent index", recommended: true },
          { id: "B", label: "Defer index", recommended: false },
        ]),
      ],
    );

    const b1DecRes = await db.query<{ id: string }>(
      `INSERT INTO issue_relay_decision (
         id, relay_run_id, workspace_id, issue_id, round, category, title, context_summary,
         options_json, status, decision_source, chosen_option, resolution_note,
         resolved_by_actor_type, resolved_by_actor_id, resolved_at
       )
       VALUES (
         gen_random_uuid(), $1, $2, $3, 2, 'b1', 'Cache board lookup helper', 'Trade-off inside relay module.',
         $4::jsonb, 'resolved', 'lead_agent', 'B', 'Prefer stateless SQL query per constitution.',
         'agent', $5, now()
       )
       RETURNING id`,
      [
        blockedRunId,
        workspace.id,
        issueBlocked.id,
        JSON.stringify([
          { id: "A", label: "In-memory cache", recommended: false },
          { id: "B", label: "Stateless SQL query", recommended: true },
        ]),
        leadId,
      ],
    );
    const b1Id = b1DecRes.rows[0]!.id;

    await db.query(
      `INSERT INTO issue_relay_run (
         id, workspace_id, issue_id, coder_agent_id, reviewer_agent_id, lead_agent_id,
         stage, round, max_context_rounds, max_total_rounds, last_summary, revision, created_by_user_id
       )
       VALUES (
         gen_random_uuid(), $1, $2, $3, $4, $5,
         'coding', 2, 8, 10, 'Implementing active feature round 2', 1, $6
       )`,
      [workspace.id, issueActive.id, coderId, reviewerId, leadId, userId],
    );

    await page.addInitScript((authToken) => {
      localStorage.setItem("multica_token", authToken!);
      localStorage.setItem("multica:chat:isOpen", "false");
    }, token);
    await page.setViewportSize({ width: 1440, height: 960 });
    await page.goto(`/${workspace.slug}/issues`, { waitUntil: "domcontentloaded" });

    // 1. All 3 issues appear; relay badges appear ONLY on B2 & Active issues.
    await expect(page.getByText(blockedTitle)).toBeVisible({ timeout: 30_000 });
    await expect(page.getByText(activeTitle)).toBeVisible();
    await expect(page.getByText(plainTitle)).toBeVisible();

    await expect(
      page.locator('[data-testid="issue-relay-badge"][data-relay-stage="b2_blocked"]'),
    ).toContainText("B2 · R4/10");
    await expect(
      page.locator('[data-testid="issue-relay-badge"][data-relay-stage="coding"]'),
    ).toContainText("8+2 · R2/10");

    // 2. Toggle 1-click "B2 Decisions (1)" filter -> only B2 blocked issue remains visible.
    const b2FilterBtn = page.getByTestId("relay-b2-filter-btn");
    await expect(b2FilterBtn).toBeVisible();
    await expect(b2FilterBtn).toContainText("1");
    await b2FilterBtn.click();

    await expect(page.getByText(blockedTitle)).toBeVisible();
    await expect(page.getByText(activeTitle)).toBeHidden();
    await expect(page.getByText(plainTitle)).toBeHidden();

    // Un-toggle filter -> all 3 issues return cleanly.
    await b2FilterBtn.click();
    await expect(page.getByText(activeTitle)).toBeVisible();
    await expect(page.getByText(plainTitle)).toBeVisible();

    // 3. Open Relay Overview Dialog -> inspect B2 queue, B1 Lead audit, and All runs.
    await page.getByTestId("relay-overview-btn").click();
    const b2Section = page.getByTestId("relay-overview-b2-section");
    const b1Section = page.getByTestId("relay-overview-b1-section");
    const allSection = page.getByTestId("relay-overview-all-section");

    await expect(b2Section).toBeVisible();
    await expect(b2Section).toContainText(blockedTitle);
    await expect(b2Section).toContainText("Approve concurrent migration 789");
    await expect(b1Section).toContainText("Cache board lookup helper");
    await expect(b1Section).toContainText("Decided by Lead");
    await expect(allSection).toContainText(blockedTitle);
    await expect(allSection).toContainText(activeTitle);

    // 4. Approve B2 inline from the Overview -> moves B2 issue to coding R5/10 and clears B2 queue.
    const b2Item = page.locator(`[data-relay-overview-b2-item="${issueBlocked.id}"]`);
    await b2Item.getByTestId("relay-overview-option-A").click();
    await b2Item.getByLabel("Custom decision").fill("Approved from board overview");
    const resolvePromise = page.waitForResponse(
      (res) =>
        res.request().method() === "POST" &&
        res.url().includes(`/api/issues/${issueBlocked.id}/relay/decisions/`),
    );
    await b2Item.getByTestId("relay-overview-approve").click();
    const resolveRes = await resolvePromise;
    expect(resolveRes.status()).toBe(200);

    await expect(b2Item).toBeHidden({ timeout: 15_000 });
    await expect(
      allSection.locator(`[data-relay-overview-run="${blockedRunId}"]`),
    ).toContainText("8+2 · R5/10");

    // 5. Lead B1 Override works inline in B1 section while stage is coding.
    const b1Item = page.locator(`[data-relay-overview-b1-item="${b1Id}"]`);
    await b1Item.getByTestId(`relay-overview-b1-override-${b1Id}`).click();
    await b1Item.getByRole("button", { name: /A — In-memory cache/ }).click();
    await b1Item.getByLabel("Custom decision").fill("Override to in-memory cache");
    await b1Item.getByRole("button", { name: "Apply Override & Re-run", exact: true }).click();
    await expect(b1Item).toContainText("Overridden", { timeout: 15_000 });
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
