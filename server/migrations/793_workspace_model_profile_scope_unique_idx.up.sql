CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS uq_workspace_model_profile_scope ON workspace_model_profile (workspace_id, COALESCE(runtime_id, '00000000-0000-0000-0000-000000000000'::uuid), model);
