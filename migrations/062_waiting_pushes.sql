-- The commit from before a git push whose deploys are not in deploy_queue yet. Without it, a server that stops right after
-- git saved the push would not know what to deploy.
ALTER TABLE stacks_repository ADD COLUMN IF NOT EXISTS push_base TEXT;

-- True while the host may still work on a deploy of the same stack that a restart of the web server cut off.
ALTER TABLE deploy_queue ADD COLUMN IF NOT EXISTS host_may_be_busy BOOLEAN NOT NULL DEFAULT FALSE;

-- Version 0.4.0 never started these pushes, and something newer was recorded since. Now that waiting pushes start with the
-- web server, they would replace it with an older version.
DELETE FROM deploy_queue waiting
USING deploy_history newer
WHERE newer.stack = waiting.stack AND newer.host = waiting.host
  AND newer.status <> 'queued' AND newer.created_at > waiting.queued_at;

DELETE FROM deploy_history marker
WHERE status = 'queued' AND NOT EXISTS (
  SELECT 1 FROM deploy_queue waiting WHERE waiting.stack = marker.stack AND waiting.host = marker.host
);
