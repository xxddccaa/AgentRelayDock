-- Structured Git delivery card for an approved 8+2 relay run: the commit and
-- branch the work landed in, the diff summary, the tests recorded, and the
-- person who confirmed or dismissed it. delivery_json holds the metadata and
-- delivery_status tracks the review state so the two cannot drift apart.
-- No foreign keys by project rule; owners clean these rows in application code.
ALTER TABLE issue_relay_run
    ADD COLUMN IF NOT EXISTS delivery_json jsonb,
    ADD COLUMN IF NOT EXISTS delivery_status text,
    ADD COLUMN IF NOT EXISTS delivery_note text,
    ADD COLUMN IF NOT EXISTS delivered_by_user_id uuid,
    ADD COLUMN IF NOT EXISTS delivered_at timestamptz;
