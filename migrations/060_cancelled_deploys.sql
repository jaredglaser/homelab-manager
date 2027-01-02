-- A deploy that the user ended, or a waiting push that the user dropped, is neither failed nor deployed.
ALTER TABLE deploy_history DROP CONSTRAINT IF EXISTS valid_status;

ALTER TABLE deploy_history ADD CONSTRAINT valid_status
  CHECK (status IN ('pending', 'in_progress', 'succeeded', 'failed', 'no_change', 'queued', 'cancelled'));
