-- name: GetIssueRelayRunByIssue :one
SELECT * FROM issue_relay_run WHERE issue_id = $1;

-- name: ListIssueRelayRunsByIssueIDs :many
-- Waiting-blocker rendering and dependency release read many runs at once so a
-- queued relay does not fan out into one relay query per prerequisite.
SELECT * FROM issue_relay_run
WHERE workspace_id = sqlc.arg('workspace_id')
  AND issue_id = ANY(sqlc.arg('issue_ids')::uuid[]);

-- name: ListQueuedIssueRelayRunsByIssueIDs :many
-- The queued runs among a set of issues, the only rows dependency release can
-- move without racing a working stage.
SELECT * FROM issue_relay_run
WHERE workspace_id = sqlc.arg('workspace_id')
  AND stage = 'queued_dependency'
  AND issue_id = ANY(sqlc.arg('issue_ids')::uuid[]);

-- name: GetIssueRelayRunByID :one
SELECT * FROM issue_relay_run WHERE id = $1;

-- name: UpsertStartIssueRelayRun :one
-- (Re)starts the issue's single relay run at round 1 in the given stage
-- (coding, or queued_dependency when it waits on blockers). The stage guard
-- makes a restart of a run that is still working a no-op (pgx.ErrNoRows) so two
-- concurrent starts cannot both claim it.
INSERT INTO issue_relay_run (
    id, workspace_id, issue_id, coder_agent_id, reviewer_agent_id, lead_agent_id,
    stage, round, max_context_rounds, max_total_rounds,
    focused_test_cmd, full_test_cmd, pending_handoff_note, blocked_reason,
    created_by_user_id
) VALUES (
    $1, $2, $3, $4, $5, $6,
    sqlc.arg('stage'), 1, 8, 10,
    $7, $8, $9, sqlc.narg('blocked_reason')::text,
    $10
)
ON CONFLICT (issue_id) DO UPDATE SET
    coder_agent_id = EXCLUDED.coder_agent_id,
    reviewer_agent_id = EXCLUDED.reviewer_agent_id,
    lead_agent_id = EXCLUDED.lead_agent_id,
    stage = EXCLUDED.stage,
    round = 1,
    max_context_rounds = 8,
    max_total_rounds = 10,
    focused_test_cmd = EXCLUDED.focused_test_cmd,
    full_test_cmd = EXCLUDED.full_test_cmd,
    active_task_id = NULL,
    last_processed_task_id = NULL,
    pending_handoff_note = EXCLUDED.pending_handoff_note,
    last_summary = NULL,
    blocked_reason = EXCLUDED.blocked_reason,
    paused_from_stage = NULL,
    delivery_json = NULL,
    delivery_status = NULL,
    delivery_note = NULL,
    delivered_by_user_id = NULL,
    delivered_at = NULL,
    revision = issue_relay_run.revision + 1,
    created_by_user_id = EXCLUDED.created_by_user_id,
    updated_at = now()
WHERE issue_relay_run.stage IN ('approved', 'failed', 'b2_blocked', 'paused', 'queued_dependency')
RETURNING *;

-- name: AdvanceIssueRelayRunWithRevision :one
-- Compare-and-swap transition. Clears active_task_id on purpose: the caller
-- enqueues the next task after winning the swap and binds it with
-- SetIssueRelayRunActiveTask, so a replayed terminal callback loses the swap
-- instead of dispatching twice.
--
-- Delivery fields are only rewritten when set_delivery is true: a transition
-- into approved replaces them with the fresh card, and any other transition
-- clears them so a stale card cannot outlive its approval. The person's note,
-- confirmer and timestamp are never carried into a new card.
UPDATE issue_relay_run SET
    stage = sqlc.arg('stage'),
    round = sqlc.arg('round'),
    max_total_rounds = COALESCE(sqlc.narg('max_total_rounds')::integer, max_total_rounds),
    active_task_id = NULL,
    last_processed_task_id = COALESCE(sqlc.narg('last_processed_task_id')::uuid, last_processed_task_id),
    pending_handoff_note = sqlc.narg('pending_handoff_note')::text,
    last_summary = COALESCE(sqlc.narg('last_summary')::text, last_summary),
    blocked_reason = sqlc.narg('blocked_reason')::text,
    full_test_cmd = COALESCE(sqlc.narg('full_test_cmd')::text, full_test_cmd),
    paused_from_stage = NULL,
    delivery_json = CASE WHEN sqlc.arg('set_delivery')::boolean THEN sqlc.narg('delivery_json')::jsonb ELSE delivery_json END,
    delivery_status = CASE WHEN sqlc.arg('set_delivery')::boolean THEN sqlc.narg('delivery_status')::text ELSE delivery_status END,
    delivery_note = CASE WHEN sqlc.arg('set_delivery')::boolean THEN NULL ELSE delivery_note END,
    delivered_by_user_id = CASE WHEN sqlc.arg('set_delivery')::boolean THEN NULL ELSE delivered_by_user_id END,
    delivered_at = CASE WHEN sqlc.arg('set_delivery')::boolean THEN NULL ELSE delivered_at END,
    revision = revision + 1,
    updated_at = now()
WHERE id = sqlc.arg('id') AND revision = sqlc.arg('revision')
RETURNING *;

-- name: SetIssueRelayRunActiveTask :one
-- Binds a freshly enqueued task to the stage that dispatched it. The stage and
-- round guard rejects the bind when a pause or human decision moved the run on
-- in between, so the caller can cancel the orphan task.
UPDATE issue_relay_run SET
    active_task_id = sqlc.arg('active_task_id'),
    revision = revision + 1,
    updated_at = now()
WHERE id = sqlc.arg('id')
  AND stage = sqlc.arg('stage')
  AND round = sqlc.arg('round')
  AND active_task_id IS NULL
RETURNING *;

-- name: RepointIssueRelayActiveTask :one
-- Follows an automatic retry: the failed task's retry child continues the same
-- relay step.
UPDATE issue_relay_run SET
    active_task_id = sqlc.arg('new_task_id'),
    revision = revision + 1,
    updated_at = now()
WHERE id = sqlc.arg('id') AND active_task_id = sqlc.arg('old_task_id')
RETURNING *;

-- name: GetIssueRelayRetryChildTask :one
SELECT id FROM agent_task_queue
WHERE parent_task_id = $1 AND status <> 'cancelled'
ORDER BY created_at DESC
LIMIT 1;

-- name: ListIssueRelayTaskCommentContents :many
-- What a relay task wrote on its own issue while it ran, oldest first. An
-- agent posts its full report as a comment and answers the run with a short
-- wrap-up, so the protocol lines a stage has to parse can sit in either place.
-- Only the task's own agent comments count: system progress rows and
-- tombstones are not the agent's answer, and a comment created before the
-- task started was only edited by it.
SELECT content FROM comment
WHERE issue_id = $1
  AND source_task_id = $2
  AND author_type = 'agent'
  AND deleted_at IS NULL
  AND created_at >= sqlc.arg('since')::timestamptz
ORDER BY created_at ASC, id ASC;

-- name: PauseIssueRelayRun :one
UPDATE issue_relay_run SET
    paused_from_stage = stage,
    stage = 'paused',
    revision = revision + 1,
    updated_at = now()
WHERE id = sqlc.arg('id')
  AND revision = sqlc.arg('revision')
  AND stage IN ('coding', 'reviewing', 'b1_pending', 'full_testing', 'queued_dependency')
RETURNING *;

-- name: PauseIssueRelayRunByActiveTasks :many
-- Pauses every working run whose active task is one of the given tasks, for the
-- cancellation paths that leave no terminal callback to move the run. The dead
-- task is unbound so resuming re-dispatches the stage. Runs already paused,
-- blocked, failed or approved are left alone.
UPDATE issue_relay_run SET
    paused_from_stage = stage,
    stage = 'paused',
    active_task_id = NULL,
    revision = revision + 1,
    updated_at = now()
WHERE active_task_id = ANY(sqlc.arg('task_ids')::uuid[])
  AND stage IN ('coding', 'reviewing', 'b1_pending', 'full_testing')
RETURNING *;

-- name: ResumeIssueRelayRun :one
-- clear_active drops an active task the caller found already terminal so the
-- stage's task can be dispatched again.
UPDATE issue_relay_run SET
    stage = COALESCE(paused_from_stage, 'coding'),
    paused_from_stage = NULL,
    active_task_id = CASE WHEN sqlc.arg('clear_active')::boolean THEN NULL ELSE active_task_id END,
    revision = revision + 1,
    updated_at = now()
WHERE id = sqlc.arg('id')
  AND revision = sqlc.arg('revision')
  AND stage = 'paused'
RETURNING *;

-- name: ListIssueRelayDecisionsByRun :many
SELECT * FROM issue_relay_decision
WHERE relay_run_id = $1
ORDER BY created_at DESC, id DESC;

-- name: GetIssueRelayDecisionByID :one
SELECT * FROM issue_relay_decision WHERE id = $1;

-- name: CreateIssueRelayDecision :one
INSERT INTO issue_relay_decision (
    id, relay_run_id, workspace_id, issue_id, round, category, title,
    context_summary, options_json, status
) VALUES (
    $1, $2, $3, $4, $5, $6, $7,
    $8, $9, $10
)
RETURNING *;

-- name: CreateResolvedIssueRelayDecision :one
-- A decision settled at creation, such as a Lead Agent's B1 call.
INSERT INTO issue_relay_decision (
    id, relay_run_id, workspace_id, issue_id, round, category, title,
    context_summary, options_json, status, decision_source, chosen_option,
    resolution_note, resolved_by_actor_type, resolved_by_actor_id, resolved_at
) VALUES (
    $1, $2, $3, $4, $5, $6, $7,
    $8, $9, 'resolved', $10, $11,
    $12, $13, $14, now()
)
RETURNING *;

-- name: ResolveIssueRelayDecision :one
-- from_statuses is 'pending' for a first resolution and 'resolved' for a human
-- override of an earlier call; anything else matches no row.
UPDATE issue_relay_decision SET
    status = sqlc.arg('status'),
    decision_source = sqlc.arg('decision_source'),
    chosen_option = sqlc.arg('chosen_option'),
    resolution_note = sqlc.narg('resolution_note')::text,
    resolved_by_actor_type = sqlc.narg('resolved_by_actor_type')::text,
    resolved_by_actor_id = sqlc.narg('resolved_by_actor_id')::uuid,
    resolved_at = now()
WHERE id = sqlc.arg('id') AND status = ANY(sqlc.arg('from_statuses')::text[])
RETURNING *;

-- name: ResolvePendingIssueRelayDecisionsByRun :exec
-- Settles every decision still waiting on a human when the run is restarted or
-- decided another way.
UPDATE issue_relay_decision SET
    status = 'resolved',
    decision_source = 'human',
    resolution_note = sqlc.arg('resolution_note')::text,
    resolved_by_actor_type = sqlc.narg('resolved_by_actor_type')::text,
    resolved_by_actor_id = sqlc.narg('resolved_by_actor_id')::uuid,
    resolved_at = now()
WHERE relay_run_id = sqlc.arg('relay_run_id') AND status = 'pending';

-- name: GetLatestPendingIssueRelayDecision :one
SELECT * FROM issue_relay_decision
WHERE relay_run_id = $1 AND status = 'pending'
ORDER BY created_at DESC, id DESC
LIMIT 1;

-- name: SetIssueRelayIssueAgentAssignee :one
-- Binds the issue to the relay's coder so its tasks belong to it. A member
-- assignee is left alone. Updating the issue through its own UPDATE keeps the
-- issue's revision and activity bookkeeping consistent with any other write.
UPDATE issue SET
    assignee_type = 'agent',
    assignee_id = sqlc.arg('assignee_id'),
    revision = revision + (CASE WHEN assignee_type = 'agent' AND assignee_id = sqlc.arg('assignee_id') THEN 0 ELSE 1 END),
    updated_at = now()
WHERE id = sqlc.arg('id') AND workspace_id = sqlc.arg('workspace_id')
  AND assignee_type IS DISTINCT FROM 'member'
RETURNING *;

-- name: ListWorkspaceRelayRuns :many
-- The workspace board: every relay run with the issue it works on and the
-- workspace prefix needed to render its identifier. Blocked red lines sort
-- first, then runs waiting on the lead, then everything still working.
SELECT sqlc.embed(r), i.number AS issue_number, i.title AS issue_title,
       i.status AS issue_status,
       w.issue_prefix AS issue_prefix
FROM issue_relay_run r
JOIN issue i ON i.id = r.issue_id
JOIN workspace w ON w.id = r.workspace_id
WHERE r.workspace_id = sqlc.arg('workspace_id')
  AND (sqlc.narg('stage')::text IS NULL OR r.stage = sqlc.narg('stage')::text)
  AND (sqlc.narg('hidden_project_ids')::uuid[] IS NULL OR NOT (COALESCE(i.project_id, '00000000-0000-0000-0000-000000000000'::uuid) = ANY(sqlc.narg('hidden_project_ids')::uuid[])))
ORDER BY (CASE WHEN r.stage = 'b2_blocked' THEN 0 WHEN r.stage = 'b1_pending' THEN 1 ELSE 2 END) ASC,
         r.updated_at DESC;

-- name: ListWorkspaceRelayDecisions :many
-- Loaded in one query for the whole board so summary rows do not fan out into
-- one decision read per run. Scoped to the visible runs so a hidden-project
-- relay's decisions never leave the server.
SELECT * FROM issue_relay_decision
WHERE relay_run_id = ANY(sqlc.arg('relay_run_ids')::uuid[])
ORDER BY created_at DESC, id DESC;

-- name: ReopenIssueRelayStage :one
-- Re-dispatches a blocked or failed run's work stage after a person chose to
-- continue. Restores the target stage and clears the block; the round is left
-- alone so the resumed task continues the same round.
UPDATE issue_relay_run SET
    stage = sqlc.arg('stage'),
    blocked_reason = NULL,
    paused_from_stage = NULL,
    active_task_id = CASE WHEN sqlc.arg('clear_active')::boolean THEN NULL ELSE active_task_id END,
    revision = revision + 1,
    updated_at = now()
WHERE id = sqlc.arg('id')
  AND revision = sqlc.arg('revision')
  AND stage = ANY(sqlc.arg('stages')::text[])
RETURNING *;

-- name: UpdateIssueRelayCommands :one
-- Replaces the relay's test commands in place. round and stage are left alone
-- so a broken command can be fixed while the run is paused, blocked, failed or
-- working instead of restarting it from round 1. An approved run matches no row.
UPDATE issue_relay_run SET
    focused_test_cmd = CASE WHEN sqlc.arg('set_focused')::boolean THEN sqlc.narg('focused_test_cmd')::text ELSE focused_test_cmd END,
    full_test_cmd = CASE WHEN sqlc.arg('set_full')::boolean THEN sqlc.narg('full_test_cmd')::text ELSE full_test_cmd END,
    revision = revision + 1,
    updated_at = now()
WHERE id = sqlc.arg('id') AND stage <> 'approved'
RETURNING *;

-- name: GetIssueRelayRunByActiveTask :one
-- The claim path reads the stage this task was dispatched for, so the daemon
-- can expose only the submission tool that stage accepts.
SELECT * FROM issue_relay_run WHERE active_task_id = $1;

-- name: UpsertIssueRelaySubmission :one
-- One row per task. A retried call from the same task overwrites the earlier
-- submission, so the stage reads the latest valid answer.
INSERT INTO issue_relay_submission (
    id, workspace_id, issue_id, relay_run_id, task_id, stage, tool, payload_json
) VALUES (
    $1, $2, $3, $4, $5, $6, $7, $8
)
ON CONFLICT (task_id) DO UPDATE SET
    stage = EXCLUDED.stage,
    tool = EXCLUDED.tool,
    payload_json = EXCLUDED.payload_json,
    updated_at = now()
RETURNING *;

-- name: GetIssueRelaySubmissionByTask :one
SELECT * FROM issue_relay_submission WHERE task_id = $1;

-- name: SetIssueRelayDeliveryReview :one
-- A person confirms or dismisses the delivery card of an approved run. Only an
-- approved run matches, so a card cannot be settled after the run moved on.
-- An optional commit_sha replaces the recorded one without dropping the rest
-- of the card.
UPDATE issue_relay_run SET
    delivery_status = sqlc.arg('status'),
    delivery_note = sqlc.narg('note')::text,
    delivery_json = CASE
        WHEN sqlc.narg('commit_sha')::text IS NULL THEN delivery_json
        ELSE jsonb_set(COALESCE(delivery_json, '{}'::jsonb), '{commit_sha}', to_jsonb(sqlc.narg('commit_sha')::text))
    END,
    delivered_by_user_id = sqlc.arg('delivered_by_user_id'),
    delivered_at = now(),
    revision = revision + 1,
    updated_at = now()
WHERE id = sqlc.arg('id') AND stage = 'approved'
RETURNING *;
