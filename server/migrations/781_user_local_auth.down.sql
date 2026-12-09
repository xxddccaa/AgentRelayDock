ALTER TABLE "user"
    DROP COLUMN IF EXISTS approval_status,
    DROP COLUMN IF EXISTS is_admin,
    DROP COLUMN IF EXISTS password_hash,
    DROP COLUMN IF EXISTS username;
