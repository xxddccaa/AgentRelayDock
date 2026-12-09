-- Add local username/password authentication, system admin flag, and registration approval status.
ALTER TABLE "user"
    ADD COLUMN IF NOT EXISTS username TEXT,
    ADD COLUMN IF NOT EXISTS password_hash TEXT,
    ADD COLUMN IF NOT EXISTS is_admin BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS approval_status TEXT NOT NULL DEFAULT 'active'
        CHECK (approval_status IN ('active', 'pending', 'rejected'));
