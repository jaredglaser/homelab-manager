-- The ID of the stacks repository this install uses. The same ID is in a file in the repository folder.
-- IF NOT EXISTS because restoring a dump from an older version keeps this table and runs this file again.
CREATE TABLE IF NOT EXISTS stacks_repository (
  id TEXT PRIMARY KEY CHECK (id <> '')
);

CREATE UNIQUE INDEX IF NOT EXISTS stacks_repository_single_key ON stacks_repository ((true));

-- Finished removals were never marked as done, so each start removed a stack that was created again under the same name.
UPDATE deploy_history SET post_success = NULL WHERE post_success IS NOT NULL AND status IN ('succeeded', 'no_change');
