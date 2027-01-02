# Change the master key

Homelab Manager encrypts its saved secrets with the `MASTER_KEY` from `.env`. Change the key if someone else may have seen it. Run all commands in the app's folder.

1. [Make a backup](backup.md).

2. Create a new key:

   ```bash
   openssl rand -base64 32
   ```

3. Add it to `.env` as a second key. Keep the old `MASTER_KEY` line for now.

   ```env
   MASTER_KEY_v2=paste-the-new-key-here
   ```

4. In `docker-compose.yml`, add this line under `environment:` of both `web` and `worker`:

   ```yaml
   MASTER_KEY_v2: ${MASTER_KEY_v2:-}
   ```

5. Start the app with both keys. The second command checks that the app sees the new one, and must print `true`.

   ```bash
   docker compose up -d
   docker compose exec web bun -e 'console.log(Boolean(process.env.MASTER_KEY_v2))'
   ```

6. Encrypt everything with the new key:

   ```bash
   docker compose exec web bun run migrate-secrets --from v1 --to v2
   ```

   If it stops with an error, nothing is lost. Fix the cause and run it again.

7. Remove the old `MASTER_KEY` line from `.env` and start the app again:

   ```bash
   docker compose up -d
   ```

Keep a copy of the new key somewhere else. Keep the old key too, for as long as you have backups from before the change, because only the old key can read them.

People who were signed in may have to sign in again.

The next time, add the new key as `MASTER_KEY_v3` and use `--from v2 --to v3`. The app always encrypts with the highest number.
