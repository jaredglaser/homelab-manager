-- The commit from before a git push whose deploys are not in deploy_queue yet. Without it, a server that stops right after
-- git saved the push would not know what to deploy.
ALTER TABLE stacks_repository ADD COLUMN IF NOT EXISTS push_base TEXT;

-- True while the host may still work on a deploy of the same stack that a restart of the web server cut off.
ALTER TABLE deploy_queue ADD COLUMN IF NOT EXISTS host_may_be_busy BOOLEAN NOT NULL DEFAULT FALSE;
