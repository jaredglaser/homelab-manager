-- The version that a rollback put back. Its commit_sha is the newest commit, which holds the same compose file. Empty for
-- rollbacks from before this column and for those whose commit could not be written. There, commit_sha is the version itself.
ALTER TABLE deploy_history ADD COLUMN IF NOT EXISTS rollback_to TEXT;
