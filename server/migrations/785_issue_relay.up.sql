-- Server-driven 8+2 relay: one run per issue plus its B1/B2 decision records.
-- No foreign keys by project rule; owners clean these rows in application code.
CREATE TABLE IF NOT EXISTS issue_relay_run (
    id uuid PRIMARY KEY,
    workspace_id uuid NOT NULL,
    issue_id uuid NOT NULL,
    coder_agent_id uuid NOT NULL,
    reviewer_agent_id uuid NOT NULL,
    lead_agent_id uuid,
    stage text NOT NULL,
    round integer NOT NULL DEFAULT 1,
    max_context_rounds integer NOT NULL DEFAULT 8,
    max_total_rounds integer NOT NULL DEFAULT 10,
    focused_test_cmd text,
    full_test_cmd text,
    active_task_id uuid,
    last_processed_task_id uuid,
    pending_handoff_note text,
    last_summary text,
    blocked_reason text,
    -- Stage to restore on resume; only set while stage = 'paused'.
    paused_from_stage text,
    revision integer NOT NULL DEFAULT 1,
    created_by_user_id uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS issue_relay_decision (
    id uuid PRIMARY KEY,
    relay_run_id uuid NOT NULL,
    workspace_id uuid NOT NULL,
    issue_id uuid NOT NULL,
    round integer NOT NULL,
    category text NOT NULL,
    title text NOT NULL,
    context_summary text NOT NULL DEFAULT '',
    options_json jsonb NOT NULL DEFAULT '[]'::jsonb,
    status text NOT NULL DEFAULT 'pending',
    decision_source text,
    chosen_option text,
    resolution_note text,
    resolved_by_actor_type text,
    resolved_by_actor_id uuid,
    created_at timestamptz NOT NULL DEFAULT now(),
    resolved_at timestamptz
);
