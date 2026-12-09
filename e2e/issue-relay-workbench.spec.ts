import "./env";

import { expect, test } from "@playwright/test";
import pg from "pg";
import { createTestApi } from "./helpers";

test("relay workbench exposes continuity metadata, live steer, and fresh/continue reruns", async ({ page }) => {
  test.setTimeout(90_000);
  const api = await createTestApi();
  const db = new pg.Client(process.env.DATABASE_URL);
  await db.connect();
  let runtimeId: string | undefined;
  let agentId: string | undefined;
  try {
    const workspace = (await api.getWorkspaces())[0]!;
    const user = await db.query<{ id: string }>(`SELECT id FROM "user" WHERE email = $1`, [api.getEmail()]);
    const userId = user.rows[0]!.id;
    const runtime = await db.query<{ id: string }>(
      `INSERT INTO agent_runtime (workspace_id, name, runtime_mode, provider, status, device_info, metadata, owner_id, last_seen_at)
       VALUES ($1, 'Workbench E2E runtime', 'cloud', 'pi', 'online', 'E2E fixture', '{}'::jsonb, $2, now()) RETURNING id`,
      [workspace.id, userId],
    );
    runtimeId = runtime.rows[0]!.id;
    const agent = await db.query<{ id: string }>(
      `INSERT INTO agent (workspace_id, name, description, instructions, runtime_mode, runtime_config, runtime_id, visibility, permission_mode, max_concurrent_tasks, owner_id)
       VALUES ($1, 'RelayWorker', '', '', 'cloud', '{}'::jsonb, $2, 'private', 'private', 1, $3) RETURNING id`,
      [workspace.id, runtimeId, userId],
    );
    agentId = agent.rows[0]!.id;

    const issue = await api.createIssue("Verify P1 relay workbench E2E");
    const rawHostDir = "/Users/alice/workspace/agent-relay-demo";
    const rawPiSessionPath = "/Users/alice/.pi/sessions/secret-run-01.jsonl";
    const run = await db.query<{ id: string }>(
      `INSERT INTO agent_task_queue (
         agent_id, runtime_id, issue_id, status, work_dir, branch_name, session_id, workflow_step, dispatched_at, started_at
       )
       VALUES ($1, $2, $3, 'running', $4, 'feat/p1-e2e', $5, 'coding', now() - interval '1 minute', now() - interval '1 minute')
       RETURNING id`,
      [agentId, runtimeId, issue.id, rawHostDir, rawPiSessionPath],
    );
    const taskId = run.rows[0]!.id;
    await db.query(
      `INSERT INTO task_supplement_capability (task_id, workspace_id, issue_id, capability) VALUES ($1, $2, $3, 'task-supplement-v1')`,
      [taskId, workspace.id, issue.id],
    );
    await db.query(
      `INSERT INTO task_context_receipt (task_id, workspace_id, issue_id, receipt)
       VALUES ($1, $2, $3, $4::jsonb)`,
      [
        taskId,
        workspace.id,
        issue.id,
        JSON.stringify({
          schema_version: 1,
          runtime: "pi",
          prompt_bytes: 100,
          brief_bytes: 50,
          brief_delivery: "inline",
          resumed_session: true,
          fresh_retry: false,
          mcp_servers: [],
          sources: [],
        }),
      ],
    );

    await page.addInitScript((token) => {
      localStorage.setItem("multica_token", token!);
      localStorage.setItem("multica:chat:isOpen", "false");
    }, api.getToken());
    await page.setViewportSize({ width: 1440, height: 960 });
    await page.goto(`/${workspace.slug}/issues/${issue.identifier}`, { waitUntil: "domcontentloaded" });

    const workbench = page.locator("[data-relay-workbench]");
    await expect(workbench).toBeVisible({ timeout: 30_000 });
    await expect(workbench).toContainText("RelayWorker");
    await expect(workbench).toContainText("coding");
    await expect(workbench).toContainText("feat/p1-e2e");
    await expect(workbench).toContainText("Resumed");
    await expect(workbench).toContainText("sess-");
    // Privacy: raw home-dir paths and raw Pi session file paths must never leak into the DOM.
    await expect(workbench).not.toContainText("/Users/alice");
    await expect(workbench).not.toContainText("secret-run-01.jsonl");

    // Live steer directly from the workbench targets the running task via /supplements.
    const steerInput = workbench.getByRole("textbox", { name: "Message for the running agent" });
    await steerInput.fill("Focus on edge-case tests first.");
    const steerReq = page.waitForResponse(
      (res) => res.request().method() === "POST" && res.url().endsWith(`/api/issues/${issue.id}/tasks/${taskId}/supplements`),
    );
    await workbench.getByRole("button", { name: "Steer", exact: true }).click();
    const steerRes = await steerReq;
    expect(steerRes.status()).toBe(201);
    await expect(steerInput).toHaveValue("");

    const suppRows = await db.query(`SELECT status FROM task_supplement WHERE task_id = $1`, [taskId]);
    expect(suppRows.rows).toHaveLength(1);

    // Transition run to completed -> workbench exposes Continue session & Fresh session controls.
    await db.query(`UPDATE agent_task_queue SET status = 'completed', completed_at = now() WHERE id = $1`, [taskId]);
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(workbench).toBeVisible({ timeout: 30_000 });
    await expect(workbench.getByRole("button", { name: "Continue session", exact: true })).toBeVisible();
    const freshBtn = workbench.getByRole("button", { name: "Fresh session", exact: true });
    await expect(freshBtn).toBeVisible();

    const rerunReq = page.waitForResponse(
      (res) => res.request().method() === "POST" && res.url().endsWith(`/api/tasks/${taskId}/rerun`),
    );
    await freshBtn.click();
    const rerunRes = await rerunReq;
    expect(rerunRes.status()).toBe(202);
    const rerunBody = await rerunRes.json();
    expect(rerunBody.session_mode).toBe("fresh");
    await expect(workbench).toHaveAttribute("data-relay-workbench", rerunBody.id);
    await expect(workbench.locator("[data-workbench-continuity]")).toHaveText("Fresh");
  } finally {
    await api.cleanup();
    if (agentId) await db.query(`DELETE FROM agent_task_queue WHERE agent_id = $1`, [agentId]);
    if (agentId) await db.query(`DELETE FROM agent WHERE id = $1`, [agentId]);
    if (runtimeId) await db.query(`DELETE FROM agent_runtime WHERE id = $1`, [runtimeId]);
    await db.end();
  }
});
