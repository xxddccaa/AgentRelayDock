-- name: SetAgentManagementEnabled :execrows
UPDATE agent SET management_enabled = sqlc.arg(enabled), updated_at = now()
WHERE id = sqlc.arg(id) AND workspace_id = sqlc.arg(workspace_id)
  AND kind = 'user' AND (NOT sqlc.arg(enabled)::boolean OR archived_at IS NULL);
