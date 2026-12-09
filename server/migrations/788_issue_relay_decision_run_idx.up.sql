CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_issue_relay_decision_run_created ON issue_relay_decision (relay_run_id, created_at DESC);
