# Updating Homelab Manager

Some versions need extra steps. If your update is in this list, start with its page. It tells you when to do the steps below.

- [From 0.3 to 0.4](0.3-to-0.4.md)

## Steps for every update

[Back up](../README.md#backup-and-restore) first. The new version changes the database when it starts, and there is no way back to the old version without a backup.

Check that the version in step 1 of the current [Quick Start](https://github.com/jaredglaser/homelab-manager/blob/main/self-hosting/README.md#quick-start) is on the [releases page](https://github.com/jaredglaser/homelab-manager/releases). It appears there once its images are published. Until then, wait with the update. With `HLM_IMAGE_TAG=main`, skip this check.

Keep your compose file, because the download replaces it:

```bash
cp docker-compose.yml "docker-compose.$(date +%Y-%m-%d-%H%M%S).yml"
```

Then download the new version's compose file with the command from that step. If you set `HLM_IMAGE_TAG`, use the file of that tag, see [Image tags](../README.md#image-tags). Repeat the changes you made to the old file, such as a `MASTER_KEY_v2` line. Then pull the images and recreate the containers:

```bash
docker compose pull
docker compose up -d
```

The worker applies any pending database migrations when it starts, so it must come up as part of every update.

New versions are cut automatically: release-please keeps a standing release PR from the merged PR titles and merging it tags `vX.Y.Z`, publishes these images, and opens a GitHub Release with generated notes. See the [GitHub Releases page](https://github.com/jaredglaser/homelab-manager/releases) or [CHANGELOG.md](../../CHANGELOG.md) for what changed in each version.
