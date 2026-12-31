# Updating Homelab Manager

If your update is in this list, follow its page instead of the steps below:

- [From 0.3 to 0.4](0.3-to-0.4.md)

## Steps for every other update

Run the commands in the app's directory.

A patch, such as from 0.4.0 to 0.4.1, needs only steps 1, 2, 4, 7 and 8. The releases page says when a compose file changes too.

1. Look up what changed on the [releases page](https://github.com/jaredglaser/homelab-manager/releases).
2. [Back up](../README.md#backup-and-restore). You can only go back to the old version with a backup.
3. Keep a copy of your compose file, because step 5 replaces it.

   ```bash
   cp docker-compose.yml "docker-compose.$(date +%Y-%m-%d-%H%M%S).yml"
   ```

4. Only if `.env` has a line with `HLM_IMAGE_TAG`: set it to the version you want, such as `0.5`. A line with `0.4` can stay as it is for a patch of 0.4. One with an exact version, such as `0.4.0`, can't.
5. Download the new compose file with the command from step 1 of the current [Quick Start](https://github.com/jaredglaser/homelab-manager/blob/main/self-hosting/README.md#quick-start). If that version is not on the releases page yet, wait until it is there. If you set another version in step 4, put its newest release in the command, such as `v0.4.0` for `0.4`.
6. If you changed the old compose file, make the same changes in the new one.
7. Start the new version.

   ```bash
   docker compose pull
   docker compose up -d
   ```

8. Update the agents. For a patch, press **Update agent** in each host's row on the **Hosts** page. For any other version, or if a host's `AGENT_IMAGE` names an exact version, change `AGENT_IMAGE` on the host, as [Image tags](../README.md#image-tags) describes.
