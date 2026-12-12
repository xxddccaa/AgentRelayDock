ALTER TABLE issue_relay_run
    DROP COLUMN IF EXISTS delivery_json,
    DROP COLUMN IF EXISTS delivery_status,
    DROP COLUMN IF EXISTS delivery_note,
    DROP COLUMN IF EXISTS delivered_by_user_id,
    DROP COLUMN IF EXISTS delivered_at;
