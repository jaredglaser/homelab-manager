# Stacks

A stack is a Compose file that Homelab Manager keeps and runs on one of your Docker hosts. You need a [Docker host](hosts/docker.md) and the operator or admin role.

## Create and deploy a stack

1. Open **Stacks** and press **New stack**.
2. Enter a name, choose the host if you have more than one, and press **Create Stack**. The deploy mode matters only if you use [git](stacks-with-git.md).
3. Paste your Compose file on the **Compose** tab and press **Save & Commit**. To try it out, you can use this one:

   ```yaml
   services:
     db:
       image: postgres:17-alpine
       environment:
         POSTGRES_PASSWORD: ${DB_PASSWORD}
       volumes:
         - data:/var/lib/postgresql/data
       restart: unless-stopped

   volumes:
     data:
   ```

4. If the file uses variables, such as `${DB_PASSWORD}`, open the **Secrets** tab, enter their values and press **Save changes**. They are stored encrypted and never go into git.
5. Press **Deploy**.

The page shows how the deploy is going. To stop it, press **Cancel** on the **Deploys** tab. The result stays on that tab, with the output of Docker Compose.

A relative path in the Compose file starts in the stack's folder on the host. `./data` is `/opt/homelab-manager/stacks/<stack-name>/data`.

## Change a stack

Edit the Compose file, press **Save & Commit**, then **Deploy**. Docker replaces only the containers whose settings changed.

To go back, open the **Deploys** tab and press **Rollback** on an earlier deploy.

## Update its images

Homelab Manager looks for newer images every 12 hours. The **Containers** tab shows what it found. Select the version of a container to read the release notes.

Press **Update images** to download the newer images and replace the containers that use them.

Homelab Manager checks images from docker.io, ghcr.io, quay.io, gcr.io, registry.k8s.io and lscr.io. To add another registry, set [`IMAGE_UPDATE_EXTRA_REGISTRIES`](environment-variables.md#image-updates).

## Stop or delete a stack

**Teardown** stops and removes the containers. The stack stays in Homelab Manager, and your volumes stay on the host.

**Delete Stack** removes the stack from Homelab Manager. You choose whether its containers keep running.

## Use a stack that already runs on the host

If its folder is in `/opt/homelab-manager/stacks` on the host, the Stacks page lists it as **Untracked**. Press **Adopt into repo** to manage it here, or **Tear down on host** to stop it.

If its folder is somewhere else, create the stack here and keep its volumes:

1. On the host, find out its name. It is in the first column of this list:

   ```bash
   docker compose ls
   ```

2. In Homelab Manager, [create a stack](#create-and-deploy-a-stack) with exactly this name and the same Compose file, but don't deploy it yet. Replace relative paths such as `./data` with the full path of the folder, and enter the values from its `.env` on the **Secrets** tab.
3. On the host, stop the old containers. Run this in the old folder:

   ```bash
   docker compose down
   ```

4. In Homelab Manager, press **Deploy**. The stack uses its old volumes again, because its name is the same.

## Images that need a build

Homelab Manager doesn't build images. A service with `build:` works only if its image is already on the host or can be downloaded.
