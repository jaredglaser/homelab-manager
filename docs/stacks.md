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

The **Deploys** tab shows how the deploy is going. **Cancel** there stops it while the images are downloading. The result stays on that tab, with the output of Docker Compose.

![The Deploys tab while the images are downloading](images/stacks/deploy-running.png)

A relative path in the Compose file starts in the stack's folder on the host. `./data` is `/opt/homelab-manager/stacks/<stack-name>/data`.

## Change a stack

Edit the Compose file, press **Save & Commit**, then **Deploy**. Docker replaces only the containers whose settings changed.

To go back to an earlier Compose file, open the **Deploys** tab and press **Rollback** on an earlier deploy. The data in your volumes doesn't change. The **Compose** tab keeps the newer file, and the next **Deploy** uses it again, so correct it there first.

## Update its images

Homelab Manager looks for newer images every 12 hours. The **Containers** tab shows what it found. Select the version of a container to read the release notes.

Press **Update images** to download the newer images and replace the containers that use them.

Homelab Manager checks images from docker.io, ghcr.io, quay.io, gcr.io, registry.k8s.io and lscr.io. To add another registry, set [`IMAGE_UPDATE_EXTRA_REGISTRIES`](environment-variables.md#image-updates).

## Stop or delete a stack

**Teardown** stops and removes the containers. The stack stays in Homelab Manager, and your volumes stay on the host.

**Delete Stack** removes the stack from Homelab Manager. You choose whether its containers keep running.

## Use a stack that already runs on the host

If its folder is in `/opt/homelab-manager/stacks` on the host, the Stacks page shows it as **Untracked** in a box named **Stack Drift**.

<img src="images/stacks/untracked.png" width="400" alt="The Stack Drift box with the untracked stack pihole and its two buttons">

Press **Adopt into repo** to manage it here. Its containers keep running, and it goes on using the `.env` file in its folder.

Before you deploy it for the first time, let the agent change the stack's files. Run this as root in the stack's folder on the host. If the folder has no `.env`, leave that out.

```bash
chown "$(docker exec hlm-agent id -u):$(docker exec hlm-agent id -g)" . docker-compose.yml .env
```

To keep the values of the `.env` file in Homelab Manager instead, enter all of them on the **Secrets** tab, and delete the file on the host before you deploy.

**Tear down on host** stops the stack and removes its containers instead.

If its folder is somewhere else, move the stack and keep its data:

1. On the host, list your stacks. Note the stack's name, and the folder of its Compose file under **CONFIG FILES**.

   ```bash
   docker compose ls -a
   ```

2. In Homelab Manager, [create a stack](#create-and-deploy-a-stack) with exactly this name and the same Compose file. Don't deploy it yet.
3. In the Compose file, replace every relative path with the full path to the old folder. For example, `./data` becomes `/home/me/nextcloud/data`. Otherwise the app starts with an empty folder.
4. If the Compose file has `env_file:`, remove it, and list its variables under `environment:`, such as `DB_PASSWORD: ${DB_PASSWORD}`.
5. Press **Save & Commit**, and enter the values from the old `.env` on the **Secrets** tab.
6. On the host, stop the old containers. Run this in the old folder, and don't add `-v`, which deletes the volumes:

   ```bash
   docker compose down
   ```

7. In Homelab Manager, press **Deploy**.

If an app starts empty, press **Teardown**, and compare the stack's name and the paths with the old ones. Your data is still in the old volumes and folders.

## Images that need a build

Homelab Manager doesn't build images. A service with `build:` works only if its image is already on the host or can be downloaded.
