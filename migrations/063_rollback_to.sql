-- The version that a rollback put back. Its commit_sha is the new commit that holds the old compose file. Empty for a
-- rollback without a commit of its own, where commit_sha is the version itself.
ALTER TABLE deploy_history ADD COLUMN IF NOT EXISTS rollback_to TEXT;
