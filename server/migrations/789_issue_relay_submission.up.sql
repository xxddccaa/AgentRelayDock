-- Structured 8+2 relay submissions: one row per task, overwritten when the
-- same task resubmits. No foreign keys by project rule; owners clean these
-- rows in application code.
CREATE TABLE IF NOT EXISTS issue_relay_submission (
    id uuid PRIMARY KEY,
    workspace_id uuid NOT NULL,
    issue_id uuid NOT NULL,
    relay_run_id uuid NOT NULL,
    task_id uuid NOT NULL,
    stage text NOT NULL,
    tool text NOT NULL,
    payload_json jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);
