# Backup and restore

Run all commands in the app's folder.

## Make a backup

1. Save the database, while the app is running:

   ```bash
   docker compose exec -T postgres sh -c 'pg_dump -U "$POSTGRES_USER" -Fc "$POSTGRES_DB"' > homelab.dump.tmp && mv homelab.dump.tmp homelab.dump
   ```

   It may print a warning about circular foreign keys, which you can ignore.

2. Save your stacks:

   ```bash
   docker compose run --rm --no-deps -T web sh -c 'test -f /data/repos/stacks.git/HEAD || { echo "No stacks repository found, nothing to back up." >&2; exit 1; }; tar czf - -C /data/repos .' > git-repos.tgz.tmp && mv git-repos.tgz.tmp git-repos.tgz
   ```

   If it says "No stacks repository found", you have no stacks yet.

3. Copy these files to another machine:

   | File | What is in it |
   |---|---|
   | `homelab.dump` | Hosts, stack secrets, git tokens, settings, stats and the deploy history |
   | `git-repos.tgz` | Your stacks with every earlier version |
   | `.env` | Your settings and the `MASTER_KEY` |
   | The file with the master key, if you set `MASTER_KEY_FILE` | The master key, which is then not in `.env` |
   | `docker-compose.yml` | The app's containers |
   | `docker-compose.override.yml` and `oidc-ca.crt`, if you have them | Your own additions |

Don't leave out `.env`. Without its `MASTER_KEY`, nobody can read the secrets in `homelab.dump`.

To run the two commands from cron, start each with `cd /path/to/homelab-manager &&`.

## Restore everything

Copy the files from the backup into the app's folder. On a new machine, create the folder first. In the commands, replace `<project>` with the folder's name.

1. Stop the app. On a new machine, the first command also creates the empty volumes.

   ```bash
   docker compose create --no-recreate
   docker compose stop
   ```

2. Restore the stacks. This replaces all stacks that the app has now.

   ```bash
   docker run --rm -v <project>_git-repos:/data -v "$PWD":/backup alpine sh -c 'tar tzf /backup/git-repos.tgz ./stacks.git/HEAD > /dev/null && find /data -mindepth 1 -delete && tar xzf /backup/git-repos.tgz -C /data'
   ```

3. Restore the database. This deletes the database that the app has now. The first line checks the backup, and if it fails, nothing is deleted.

   ```bash
   docker compose run --rm -T postgres pg_restore -f /dev/null < homelab.dump &&
   docker compose rm -sf postgres &&
   docker volume rm <project>_pgdata &&
   docker compose up -d --wait postgres &&
   docker compose exec -T postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "SELECT timescaledb_pre_restore();"' &&
   docker compose exec -T postgres sh -c 'pg_restore -U "$POSTGRES_USER" -d "$POSTGRES_DB"' < homelab.dump &&
   docker compose exec -T postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "SELECT timescaledb_post_restore();"'
   ```

   If a later line fails, fix the cause and run the whole block again.

4. Start the app, and open the Stacks page to see that your stacks are back.

   ```bash
   docker compose up -d
   ```

## Restore only a part

- **Only the stacks:** copy only `git-repos.tgz` into the app's folder, and skip the step that restores the database.
- **Only the database:** copy only `homelab.dump` into the app's folder, and skip the step that restores the stacks. If you changed the `MASTER_KEY` since the backup, put the one from the backup back into `.env`.

If the Stacks page then says "The stacks repository is not in its folder", follow [Start over](#start-over).

If you have no backup of the database, install the app again and restore only the stacks. Then add your hosts and secrets again.

## Start over

The Stacks page says "The stacks repository is not in its folder" when the folder is empty or holds a different repository than before. Until you fix this, the app changes no stack.

Most often, a disk or a network share isn't mounted. Mount it, run `docker compose restart web` and press **Check again**. If you replaced the volume with a folder of your own, it must be the folder that contains `stacks.git`, not `stacks.git` itself.

If you restored or replaced the repository, or if it is gone for good, tell the app to use what is in the folder now. Your hosts and the deploy history stay.

1. Make the app forget the old repository:

   ```bash
   docker compose exec -T postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "DELETE FROM stacks_repository;"'
   ```

2. Open the Stacks page. If the folder is empty, the app creates a new repository there. Stacks that still run on your hosts are shown as **Untracked** under **Stack Drift**. Press **Adopt into repo** to manage them again.

### Use your own git clone

If you have a clone of the stacks on another machine, you can put it back before you start over.

1. On the machine with the clone, run this command and copy the new folder `stacks.git` into the app's folder:

   ```bash
   git clone --bare <path-to-your-clone> stacks.git
   ```

2. In the app's folder, run this. `<project>` is the folder's name.

   ```bash
   docker run --rm -v <project>_git-repos:/data -v "$PWD":/backup alpine sh -c 'test -f /backup/stacks.git/HEAD && rm -rf /data/stacks.git && cp -r /backup/stacks.git /data/'
   ```

3. Make the app forget the old repository, with the command above, and open the Stacks page.
