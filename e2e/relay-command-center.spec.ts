import "./env";

import { expect, test, type Locator, type Page } from "@playwright/test";
import pg from "pg";
import { createTestApi } from "./helpers";

const RELAY_ROLES = [
  { label: "Coder", systemKey: "relay_coder" },
  { label: "Reviewer", systemKey: "relay_reviewer" },
  { label: "Lead", systemKey: "relay_lead" },
] as const;

interface RelayFixtureContext {
  api: Awaited<ReturnType<typeof createTestApi>>;
  db: pg.Client;
  workspace: { id: string; slug: string };
  userId: string;
  runtimeId: string;
  agentIds: string[];
  coderId: string;
  reviewerId: string;
  leadId: string;
  trackedIssueIds: string[];
  token: string;
  cleanup: () => Promise<void>;
}

async function createRelayFixtureContext(prefix: string): Promise<RelayFixtureContext> {
  const api = await createTestApi();
  const token = api.getToken();
  if (!token) {
    throw new Error("E2E login did not return an auth token");
  }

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
       VALUES ($1, $2, 'cloud', 'claude', 'online', 'E2E relay command center fixture', '{}'::jsonb, $3, now())
       RETURNING id`,
      [workspace.id, runtimeName, userId],
    );
    runtimeId = rtRes.rows[0]!.id;

    // Stamp relay system_key values so /agents renders the 8+2 team tier toggle.
    for (const role of RELAY_ROLES) {
      const aRes = await db.query<{ id: string }>(
        `INSERT INTO agent (workspace_id, name, description, instructions, runtime_mode, runtime_config, runtime_id, visibility, permission_mode, max_concurrent_tasks, owner_id, system_key)
         VALUES ($1, $2, '', '', 'cloud', '{}'::jsonb, $3, 'private', 'private', 1, $4, $5)
         RETURNING id`,
        [workspace.id, `${prefix}${role.label}-${suffix}`, runtimeId, userId, role.systemKey],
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
      agentIds,
      coderId,
      reviewerId,
      leadId,
      trackedIssueIds,
      token,
      cleanup,
    };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

async function initAuthenticatedPage(page: Page, token: string): Promise<void> {
  await page.addInitScript((authToken) => {
    localStorage.setItem("multica_token", authToken);
    localStorage.setItem("multica:chat:isOpen", "false");
  }, token);
  await page.setViewportSize({ width: 1440, height: 960 });
}

async function assertNoLegacyExternalLinks(page: Page): Promise<void> {
  await expect(page.locator('a[href*="multica.ai"], a[href*="discord.gg"]')).toHaveCount(0);
}

async function assertNoHorizontalOverflow(target: Page | Locator): Promise<void> {
  const dimensions =
    "goto" in target
      ? await target.evaluate(() => ({
          scrollWidth: document.documentElement.scrollWidth,
          clientWidth: document.documentElement.clientWidth,
        }))
      : await target.evaluate((el) => ({
          scrollWidth: el.scrollWidth,
          clientWidth: el.clientWidth,
        }));
  expect(dimensions.scrollWidth).toBeLessThanOrEqual(dimensions.clientWidth + 2);
}

test("full-width /relay command center navigates from sidebar and switches across all 6 views", async ({
  page,
}) => {
  test.setTimeout(60_000);
  const ctx = await createRelayFixtureContext("CmdCenter");
  const { api, db, workspace, userId, coderId, reviewerId, leadId, trackedIssueIds, token } = ctx;

  try {
    const suffix = Date.now().toString(36);
    const issueCoding = await api.createIssue(`CmdCenter Coding ${suffix}`);
    const issueApproved = await api.createIssue(`CmdCenter Approved ${suffix}`);
    trackedIssueIds.push(issueCoding.id, issueApproved.id);

    await db.query(
      `INSERT INTO issue_relay_run (
         id, workspace_id, issue_id, coder_agent_id, reviewer_agent_id, lead_agent_id,
         stage, round, max_context_rounds, max_total_rounds, last_summary, revision, created_by_user_id
       )
       VALUES (
         gen_random_uuid(), $1, $2, $3, $4, $5,
         'coding', 1, 8, 10, 'Active coding relay', 1, $6
       )`,
      [workspace.id, issueCoding.id, coderId, reviewerId, leadId, userId],
    );

    const delivery = {
      commit_sha: "abcdef1234567890abcdef1234567890abcdef12",
      branch: "selfdev/r3-e2e-relay-command-center",
      diff_stat: "README.md | 2 +-\n1 file changed, 1 insertion(+), 1 deletion(-)",
      dirty_files: [],
      test_summary: "Focused checks passed",
    };

    await db.query(
      `INSERT INTO issue_relay_run (
         id, workspace_id, issue_id, coder_agent_id, reviewer_agent_id, lead_agent_id,
         stage, round, max_context_rounds, max_total_rounds, last_summary,
         delivery_json, delivery_status, revision, created_by_user_id, updated_at
       )
       VALUES (
         gen_random_uuid(), $1, $2, $3, $4, $5,
         'approved', 1, 8, 10, 'Approved relay delivery',
         $6::jsonb, 'pending_review', 1, $7, now()
       )`,
      [workspace.id, issueApproved.id, coderId, reviewerId, leadId, JSON.stringify(delivery), userId],
    );

    await initAuthenticatedPage(page, token);
    await page.goto(`/${workspace.slug}/issues`, { waitUntil: "domcontentloaded" });

    const sidebarRelayLink = page.getByTestId("sidebar-relay-link");
    await expect(sidebarRelayLink).toBeVisible({ timeout: 30_000 });
    await sidebarRelayLink.click();

    await expect(page).toHaveURL(/\/relay/, { timeout: 15_000 });
    await expect(page.getByTestId("relay-command-center-page")).toBeVisible({ timeout: 15_000 });
    await expect(page).toHaveTitle(/AgentRelayDock/);
    await assertNoHorizontalOverflow(page);

    // List view: verify search and stage filter controls against fixture rows.
    const allSection = page.getByTestId("relay-overview-all-section");
    await expect(allSection).toContainText(issueCoding.identifier, { timeout: 15_000 });
    await expect(allSection).toContainText(issueApproved.identifier);

    const searchInput = page.getByTestId("relay-list-search");
    await expect(searchInput).toBeVisible();
    await searchInput.fill(issueCoding.identifier);
    await expect(allSection).toContainText(issueCoding.identifier);
    await expect(allSection).not.toContainText(issueApproved.identifier);
    await searchInput.fill("");
    await expect(allSection).toContainText(issueApproved.identifier);

    await expect(page.getByTestId("relay-list-stage-filter")).toBeVisible();
    await page.getByTestId("relay-list-filter-approved").click();
    await expect(allSection).toContainText(issueApproved.identifier);
    await expect(allSection).not.toContainText(issueCoding.identifier);
    await page.getByTestId("relay-list-filter-all").click();
    await expect(allSection).toContainText(issueCoding.identifier);

    // 1. Pipeline DAG view.
    await page.getByTestId("relay-overview-view-pipeline").click();
    await expect(page.getByTestId("relay-pipeline-filter-toggle")).toBeVisible({ timeout: 15_000 });
    const pipelineActiveBtn = page.getByTestId("relay-pipeline-filter-active");
    const pipelineAllBtn = page.getByTestId("relay-pipeline-filter-all");
    await pipelineActiveBtn.click();
    await expect(pipelineActiveBtn).toHaveAttribute("aria-pressed", "true");
    await pipelineAllBtn.click();
    await expect(pipelineAllBtn).toHaveAttribute("aria-pressed", "true");

    // 2. Queue view + AI decompose dialog overflow check.
    await page.getByTestId("relay-overview-view-queue").click();
    const decomposeTrigger = page.getByTestId("relay-epic-decompose-trigger");
    await expect(decomposeTrigger).toBeVisible({ timeout: 15_000 });
    await decomposeTrigger.click();
    const decomposeDialog = page.getByTestId("relay-epic-decompose-dialog");
    await expect(decomposeDialog).toBeVisible({ timeout: 15_000 });
    await assertNoHorizontalOverflow(decomposeDialog);
    await assertNoHorizontalOverflow(page);
    await page.keyboard.press("Escape");
    await expect(decomposeDialog).toBeHidden();

    // 3. Digest view.
    await page.getByTestId("relay-overview-view-digest").click();
    await expect(page.getByTestId("relay-digest-efficiency")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId("relay-digest-copy-brief")).toBeVisible();

    // 4. Analytics view.
    await page.getByTestId("relay-overview-view-analytics").click();
    await expect(page.getByTestId("relay-analytics-trend-range")).toBeVisible({ timeout: 15_000 });

    // 5. Mission Wall view.
    await page.getByTestId("relay-overview-view-mission").click();
    await expect(page.getByTestId("mission-wall-filter")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId("mission-wall-refresh")).toBeVisible();
  } finally {
    await ctx.cleanup();
  }
});

test("workspace pages clean legacy links/placeholders, mount relay team tier card, and keep pitfall dialog overflow-free", async ({
  page,
}) => {
  test.setTimeout(60_000);
  const ctx = await createRelayFixtureContext("CmdCenterBrand");
  const { workspace, token } = ctx;

  try {
    await initAuthenticatedPage(page, token);

    // /agents: expand the collapsed 8+2 tier card and check legacy links.
    await page.goto(`/${workspace.slug}/agents`, { waitUntil: "domcontentloaded" });
    const tierToggle = page.getByTestId("agents-relay-tier-toggle");
    await expect(tierToggle).toBeVisible({ timeout: 30_000 });
    await tierToggle.click();
    await expect(page.getByTestId("relay-team-tier-card")).toBeVisible({ timeout: 15_000 });
    await assertNoLegacyExternalLinks(page);

    // /runtimes: wait for initial load to settle, then verify placeholders are gone.
    await page.goto(`/${workspace.slug}/runtimes`, { waitUntil: "domcontentloaded" });
    // PageHeader renders <header data-mc="page-header"> inside <main>, so it has no banner role.
    await expect(page.locator('[data-mc="page-header"]')).toBeVisible({ timeout: 30_000 });
    await expect(page.locator('[data-slot="skeleton"]')).toHaveCount(0, { timeout: 15_000 });
    const runtimesText = await page.evaluate(() => document.body.innerText);
    expect(runtimesText).not.toContain("Cursor Cloud Agents");
    expect(runtimesText).not.toContain("Claude Managed Agents");
    await assertNoLegacyExternalLinks(page);

    // /skills: open pitfall learn dialog and verify preview + zero horizontal overflow.
    await page.goto(`/${workspace.slug}/skills`, { waitUntil: "domcontentloaded" });
    const learnTrigger = page.getByRole("button", {
      name: /Learn from Reviews|从评审沉淀避坑 Skill/,
    });
    await expect(learnTrigger).toBeVisible({ timeout: 30_000 });
    await learnTrigger.click();
    const pitfallDialog = page.getByRole("dialog");
    await expect(pitfallDialog).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId("pitfall-skill-preview")).toBeVisible();
    await assertNoHorizontalOverflow(pitfallDialog);
    await assertNoHorizontalOverflow(page);
    await assertNoLegacyExternalLinks(page);
    await page.keyboard.press("Escape");
    await expect(pitfallDialog).toBeHidden();
  } finally {
    await ctx.cleanup();
  }
});
