# Release checks

Use test machines only. For each step, write down passed or failed and what you saw.

You need:

- a machine with Docker for the app, which you can restart at any time
- a second machine with Docker for an agent
- an empty machine for the fresh install
- a machine with ZFS and a test pool that mirrors two disks
- a Proxmox VE machine
- HTTPS and a sign-in provider, as in the [sign-in guide](../../../self-hosting/sign-in.md), with one admin, one operator and one viewer
- a phone. If you have none, ask the maintainer to do the checks under [Phone](#phone).

## Before the release

These checks run with the `main` images. Use `main` wherever the update guide names the new version: in `HLM_IMAGE_TAG`, in `AGENT_IMAGE` and in the address of a compose file. Write down which commit the images were built from.

### Update an existing install

Install the last published release. Set up sign-in, a Docker host, a ZFS node, a Proxmox cluster, a git token and two running stacks, one of them with a secret.

| Do | What you must see |
|---|---|
| Update the app with the [update guide](../../../self-hosting/updating/README.md). Leave the agent on the old version. | Every command in the guide works. Users, hosts, stacks, secrets and history are still there. The stacks' containers kept running. |
| With the old agent, deploy a stack and open a log and a terminal. | All three work, or the app says that the agent must be updated. |
| Press **Update agent** on the Hosts page. | The app confirms the update, and live numbers come back. |
| Do what the milestone's description tells users to do, and the steps for the agent in the update guide. | The Hosts page shows `main` for the agent, and live numbers come back. |

Use this install for all the checks below, except the fresh install.

### Fresh install

In the Quick Start, put `main` in place of the version in the address of the compose file, and add `HLM_IMAGE_TAG=main` to `.env`.

| Do | What you must see |
|---|---|
| Follow the [Quick Start](../../../self-hosting/README.md#quick-start) and the [sign-in guide](../../../self-hosting/sign-in.md) on an empty machine. | The app opens over HTTPS, and you can sign in. |
| Press **Add Docker host** and follow the dialog. | The host is healthy, its address starts with `https://`, and its containers are on the Docker page. |
| Deploy a stack to that host. | The stack's container runs. |

### Sign-in

| Do | What you must see |
|---|---|
| Open the app in a private window. | The sign-in page, and no data. |
| Sign in as an admin, an operator and a viewer. | The operator can deploy. The viewer can open the pages, but has no way to deploy or change a host. |
| Sign out. | The sign-in page. The browser's back button shows no data. |

### ZFS nodes and Proxmox clusters

| Do | What you must see |
|---|---|
| Remove the ZFS node. Skip the commands that the app shows for cleaning up the node. Then press **Add ZFS node** and follow the dialog. | The node's pools are on the ZFS page, with live numbers. |
| Remove the Proxmox cluster, then press **Add cluster** and follow the dialog. | The cluster's machines are on the Proxmox page, with live numbers. |

### Stacks

| Do | What you must see |
|---|---|
| Create a stack with a secret, and deploy it. | The container runs and has the secret's value. |
| Change the compose file, press **Save & Commit**, then **Deploy**. | The container has the change. |
| Roll back to the first deploy on the **Deploys** tab. | The container is as it was before the change. |
| Stop and restart a container on the **Containers** tab. | Its state changes on the page without a reload. |
| Turn on **Auto Deploy** in a stack's settings, clone the [git repository](../../../docs/git-stacks-repo.md), and push a compose file that this stack never had before. | The push is accepted, and the stack deploys by itself. |
| Push an image name that doesn't exist, then push another image that does. | The first deploy fails and names the image. The second one succeeds. |
| On the host, edit `/opt/homelab-manager/stacks/<stack>/docker-compose.yml`. Then press **Refresh** on the Stacks page. | The app shows that the stack differs. **Redeploy repo version** puts it right. |
| Press **Teardown**. | The containers are gone, and the stack is still in the list. |
| Delete a stack with its containers. | The containers are gone, and the stack is no longer in the list. Its folder stays on the host, so **Stack Drift** can show it as untracked. |

### Image update

On the agent's machine, give an old image the newest tag. Then deploy a stack that uses `nginx:alpine`:

```bash
docker pull nginx:1.27-alpine
docker tag nginx:1.27-alpine nginx:alpine
```

| Do | What you must see |
|---|---|
| Open the **Containers** tab. If there is no notice yet, press **Check for updates**. | The app says that an update is available. |
| Press **Update images**. | The container runs the new image, and the notice is gone. |

### Containers

Open the terminal of a container on the Docker page. Use the icons at the top of that window. Their names show when you point at them.

| Do | What you must see |
|---|---|
| Press **Stop**, then cancel. Do the same with **Restart**. | The app asks first. The container and the terminal go on. |
| Press **Stop** and confirm, then press **Start**. | The state changes on the page without a reload. **Start** doesn't ask. |
| Press **Restart** and confirm. | The container runs again, with live numbers. |

### Logs and terminal

| Do | What you must see |
|---|---|
| Open the log of a container that writes a numbered line every second. | New lines arrive. No number is missing or there twice. |
| Restart the container while its log is open. | The log goes on by itself. |
| Open a terminal and run a command. | The command's output. |
| Leave the terminal alone for 12 minutes, then run another command. | It still works. |

### ZFS

| Do | What you must see |
|---|---|
| Run `zpool offline <pool> <disk>` for a disk of the test pool. | Within a minute, the ZFS page shows a warning and the pool as Degraded, without a reload. |
| Run `zpool online <pool> <disk>`. | The warning goes away, and the pool is Online. |

### Restarts

Keep the Docker page, a log and a stack page open, and don't reload them.

| Do | What you must see |
|---|---|
| Restart `web`, `worker`, `postgres`, the agent and its `socket-proxy`, one at a time. | After each one, all three pages are live again within a minute. |
| Restart `web` during a deploy that takes at least 30 seconds. | The stack page doesn't stay in progress, the **Deploys** tab shows how the deploy ended, and the next deploy works. |
| Restart the app's whole machine. | The app comes back by itself, with all its data. |

### Phone

Use Safari on an iPhone or Chrome on an Android phone. The phone view in a computer's browser doesn't show what the keyboard covers.

| Do | What you must see |
|---|---|
| Open Docker, Stacks, one stack, ZFS, Proxmox, Hosts and Settings, with the phone upright and then sideways. | No page is wider than the screen, and nothing covers a button. |
| Open a container's row on the Docker page. | All its buttons are on the screen. |
| Edit a compose file, save it and deploy. | You can read the file and reach every button. |
| Open a log and scroll it, then close it. | The text scrolls, and the close button is always in reach. |
| Open a terminal, type a few commands and scroll, then close it. | The line you type stays above the keyboard, and the close button is always in reach. |

### Errors in the logs

| Do | What you must see |
|---|---|
| Read the logs of `web`, `worker`, `postgres`, the agent and `socket-proxy`. | No errors, apart from the ones your own steps caused and the normal ones below. |
| Open the browser's console, then deploy a stack and open a log and a terminal. | No errors. |

These lines are normal:

- On the first start of a new install, `web` logs lines with `failed, trying again`, and `postgres` logs errors about missing tables. Both stop once the worker has created the tables.
- `socket-proxy` warns about `missing timeouts` at every start.
- `socket-proxy` logs a few requests that were answered with 400, 403 or 404.

## After the release

These checks need the published images.

| Do | What you must see |
|---|---|
| Open the [releases page](https://github.com/jaredglaser/homelab-manager/releases). | The new version, with what users must do. |
| Install the release before it, with the guide at that version's tag on GitHub. Set `HLM_IMAGE_TAG` to its full version, such as `0.4.0`. | The app opens, and you can sign in. |
| Add a Docker host. Before you start the agent, change the end of `AGENT_IMAGE` in its `.env` to the same version. Then deploy a stack. | The Hosts page shows the old version for the agent, and the stack's container runs. |
| Update the app with the newest update guide. | The app runs the new version, and everything you set up is still there. |
| Press **Update agent** on the Hosts page. | The app confirms the new version, and live numbers come back. |
| Do the steps for the agent in the update guide. | The Hosts page shows the new version and has no notice about it. |
| Follow the Quick Start on an empty machine, and add a Docker host. | The app and the agent run the new version. |
