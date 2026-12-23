-- The ID of the stacks repository this install uses. The same ID is in a file in the repository folder.
-- IF NOT EXISTS because restoring a dump from an older version keeps this table and runs this file again.
CREATE TABLE IF NOT EXISTS stacks_repository (
  id TEXT PRIMARY KEY CHECK (id <> '')
);

CREATE UNIQUE INDEX IF NOT EXISTS stacks_repository_single_key ON stacks_repository ((true));
