-- Workspace model personality profiles: per-model capability notes plus an
-- optional per-runtime override. quota_note stays workspace-local and is
-- hidden from plain members. No foreign keys by project rule; owners clean
-- dependent rows in application code.
CREATE TABLE IF NOT EXISTS workspace_model_profile (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id uuid NOT NULL,
    runtime_id uuid,
    model text NOT NULL,
    speed_tier text NOT NULL DEFAULT '',
    speed_note text NOT NULL DEFAULT '',
    reasoning_tier text NOT NULL DEFAULT '',
    best_roles text[] NOT NULL DEFAULT '{}',
    personality text NOT NULL DEFAULT '',
    strengths text NOT NULL DEFAULT '',
    weaknesses text NOT NULL DEFAULT '',
    quota_note text NOT NULL DEFAULT '',
    avoid_by_default boolean NOT NULL DEFAULT false,
    priority integer NOT NULL DEFAULT 0,
    steer_after_tool_calls integer,
    escalate_after_tool_calls integer,
    updated_by_actor_type text,
    updated_by_actor_id uuid,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);
