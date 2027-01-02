# Updating Homelab Manager

For these updates, follow their own page:

- [From 0.3 to 0.4](0.3-to-0.4.md)
- [From 0.4.0 to 0.4.1](0.4.0-to-0.4.1.md)

For every other update, follow the steps below. The examples update to version 0.5.0. Replace `0.5` and `v0.5.0` with your new version.

1. Read the notes of the new version on the [releases page](https://github.com/jaredglaser/homelab-manager/releases). They tell you if this update needs anything else.

2. [Make a backup](../backup.md#make-a-backup). You need it if you want to go back to the old version.

3. In the app's directory, set the new version in `.env`. If `.env` has no `HLM_IMAGE_TAG` yet, add it.

   ```env
   HLM_IMAGE_TAG=0.5
   ```

4. Download the new compose file. If you changed the old file yourself, make the same changes in the new one.

   ```bash
   cp docker-compose.yml docker-compose.old.yml
   curl -fO https://raw.githubusercontent.com/jaredglaser/homelab-manager/v0.5.0/self-hosting/docker-compose.yml
   ```

5. Start the new version.

   ```bash
   docker compose pull
   docker compose up -d
   ```

6. Update the agent on each Docker host. Set the new version in the `.env` in the agent's directory:

   ```env
   AGENT_IMAGE=ghcr.io/jaredglaser/homelab-manager-agent:0.5
   ```

   Then start the new agent there:

   ```bash
   docker compose pull
   docker compose up -d
   ```

## Choose a version

`HLM_IMAGE_TAG` in the app's `.env` decides which version `docker compose pull` downloads:

| Value | What you get |
|---|---|
| `0.4` | The newest 0.4 release, with every fix, but never 0.5 by surprise |
| `0.4.1` | Exactly this release |
| `latest` | The newest release. This is the default. |
| `main` | Work that isn't released yet. Use it only for testing. |

Each agent has its version in `AGENT_IMAGE`, in the `.env` on its host. Use the same version as for the app. The **Hosts** page shows which agents have a different one.

Once a newer version has started, you can go back to an older one only with a backup.
