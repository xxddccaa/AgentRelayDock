-- name: UpsertTaskContextReceipt :exec
-- One receipt per task (MUL-9013). A re-report for the same task — the
-- fresh-session retry after a rejected resume — replaces the first.
INSERT INTO task_context_receipt (task_id, workspace_id, issue_id, receipt)
VALUES (@task_id, @workspace_id, sqlc.narg(issue_id), @receipt)
ON CONFLICT (task_id) DO UPDATE
SET receipt = EXCLUDED.receipt,
    updated_at = now()
WHERE NOT COALESCE((task_context_receipt.receipt->>'fresh_retry')::boolean, false)
   OR COALESCE((EXCLUDED.receipt->>'fresh_retry')::boolean, false);

-- name: GetTaskContextReceipt :one
SELECT task_id, workspace_id, receipt, created_at, updated_at
FROM task_context_receipt
WHERE task_id = $1;

-- name: ListTaskContextReceipts :many
-- Batch read for run-history surfaces that report how a run actually started:
-- whether the provider resumed the prior session or the run fell back to a
-- fresh one. Absent rows mean the daemon has not reported yet.
SELECT task_id, receipt
FROM task_context_receipt
WHERE workspace_id = @workspace_id
  AND task_id = ANY(@task_ids::uuid[]);
