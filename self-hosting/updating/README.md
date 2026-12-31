# Updating Homelab Manager

If your update is in this list, follow its page instead of the steps below:

- [From 0.3 to 0.4](0.3-to-0.4.md)

## Steps for every other update

Run the commands in the app's directory.

1. Look up what changed on the [releases page](https://github.com/jaredglaser/homelab-manager/releases).
2. [Back up](../README.md#backup-and-restore). You can only go back to the old version with a backup.
3. Keep a copy of your compose file, because the next step replaces it.

   ```bash
   cp docker-compose.yml "docker-compose.$(date +%Y-%m-%d-%H%M%S).yml"
   ```

4. Download the new compose file with the command from step 1 of the current [Quick Start](https://github.com/jaredglaser/homelab-manager/blob/main/self-hosting/README.md#quick-start). If that version is not on the releases page yet, wait until it is there. If `.env` sets `HLM_IMAGE_TAG`, that line decides the version: with `0.4` you only get the patches of 0.4. Change it to the version you want and use the compose file of that version, see [Image tags](../README.md#image-tags).
5. If you changed the old compose file, make the same changes in the new one.
6. Start the new version.

   ```bash
   docker compose pull
   docker compose up -d
   ```
