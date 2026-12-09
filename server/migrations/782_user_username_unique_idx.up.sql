-- Enforce case-insensitive uniqueness for live usernames.
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS idx_user_username_lower_unique
    ON "user" (LOWER(username))
    WHERE username IS NOT NULL AND deleted_at IS NULL;
