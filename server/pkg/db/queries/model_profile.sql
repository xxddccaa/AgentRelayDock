-- name: ListWorkspaceModelProfiles :many
SELECT * FROM workspace_model_profile
WHERE workspace_id = sqlc.arg('workspace_id')
  AND (sqlc.narg('runtime_id')::uuid IS NULL OR runtime_id = sqlc.narg('runtime_id')::uuid)
  AND (sqlc.narg('model')::text IS NULL OR model = sqlc.narg('model')::text)
ORDER BY priority DESC, model ASC, runtime_id NULLS FIRST, created_at ASC, id ASC;

-- name: GetWorkspaceModelProfileByScope :one
SELECT * FROM workspace_model_profile
WHERE workspace_id = sqlc.arg('workspace_id')
  AND runtime_id IS NOT DISTINCT FROM sqlc.narg('runtime_id')::uuid
  AND model = sqlc.arg('model');

-- name: UpsertWorkspaceModelProfile :one
INSERT INTO workspace_model_profile (
    id, workspace_id, runtime_id, model, speed_tier, speed_note, reasoning_tier,
    best_roles, personality, strengths, weaknesses, quota_note, avoid_by_default,
    priority, steer_after_tool_calls, escalate_after_tool_calls,
    updated_by_actor_type, updated_by_actor_id
) VALUES (
    COALESCE(sqlc.narg('id')::uuid, gen_random_uuid()),
    sqlc.arg('workspace_id'),
    sqlc.narg('runtime_id')::uuid,
    sqlc.arg('model'),
    sqlc.arg('speed_tier'),
    sqlc.arg('speed_note'),
    sqlc.arg('reasoning_tier'),
    sqlc.arg('best_roles')::text[],
    sqlc.arg('personality'),
    sqlc.arg('strengths'),
    sqlc.arg('weaknesses'),
    sqlc.arg('quota_note'),
    sqlc.arg('avoid_by_default'),
    sqlc.arg('priority'),
    sqlc.narg('steer_after_tool_calls')::integer,
    sqlc.narg('escalate_after_tool_calls')::integer,
    sqlc.narg('updated_by_actor_type')::text,
    sqlc.narg('updated_by_actor_id')::uuid
)
ON CONFLICT (workspace_id, COALESCE(runtime_id, '00000000-0000-0000-0000-000000000000'::uuid), model)
DO UPDATE SET
    speed_tier = EXCLUDED.speed_tier,
    speed_note = EXCLUDED.speed_note,
    reasoning_tier = EXCLUDED.reasoning_tier,
    best_roles = EXCLUDED.best_roles,
    personality = EXCLUDED.personality,
    strengths = EXCLUDED.strengths,
    weaknesses = EXCLUDED.weaknesses,
    quota_note = EXCLUDED.quota_note,
    avoid_by_default = EXCLUDED.avoid_by_default,
    priority = EXCLUDED.priority,
    steer_after_tool_calls = EXCLUDED.steer_after_tool_calls,
    escalate_after_tool_calls = EXCLUDED.escalate_after_tool_calls,
    updated_by_actor_type = EXCLUDED.updated_by_actor_type,
    updated_by_actor_id = EXCLUDED.updated_by_actor_id,
    updated_at = now()
RETURNING *;

-- name: DeleteWorkspaceModelProfile :execrows
DELETE FROM workspace_model_profile
WHERE workspace_id = sqlc.arg('workspace_id')
  AND runtime_id IS NOT DISTINCT FROM sqlc.narg('runtime_id')::uuid
  AND model = sqlc.arg('model');

-- name: DeleteModelProfilesByRuntime :exec
DELETE FROM workspace_model_profile
WHERE runtime_id = $1;

-- name: LockWorkspaceForModelProfileUpsert :one
-- Shared lock held until commit: profile writers do not block each other, but a
-- workspace teardown holding FOR UPDATE either commits first (no row here, 404)
-- or waits and sweeps the profile this transaction writes.
SELECT id FROM workspace WHERE id = $1 FOR KEY SHARE;

-- name: LockAgentRuntimeForModelProfileUpsert :one
-- Runtime teardown and legacy merge lock the runtime FOR UPDATE. Holding this
-- shared lock until commit makes that lock wait and then sweep the profile, or
-- makes this lookup wake to a deleted runtime and answer 404.
SELECT id FROM agent_runtime
WHERE id = $1 AND workspace_id = $2
FOR KEY SHARE;
