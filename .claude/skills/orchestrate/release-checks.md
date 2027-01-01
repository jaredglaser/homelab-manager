# Release checks

Use test machines only. For each step, write down passed or failed and what you saw.

You need:

- a machine with Docker for the app, and a second one for an agent
- a machine with ZFS and a test pool that mirrors two disks
- a Proxmox VE machine
- HTTPS and a sign-in provider, as in the [sign-in guide](../../../self-hosting/sign-in.md)

## Before the release

These checks run with the `main` images. The [image tags](../../../self-hosting/README.md#image-tags) section shows how to use them for the app and for an agent. Write down which commit they were built from.

### Update an existing install

Install the last published release. Set up sign-in, a Docker host, a ZFS node, a Proxmox cluster, a git token and two running stacks, one of them with a secret.

| Do | What you must see |
|---|---|
| Update the app with the [update guide](../../../self-hosting/updating/README.md), to `main`. Leave the agent on the old version. | Every command in the guide works. Users, hosts, stacks, secrets and history are still there. The stacks' containers kept running. |
| With the old agent, deploy a stack and open a log and a terminal. | All three work, or the app says that the agent must be updated. |
| Do what the milestone's description tells users to do, and update the agent to `main`. | The Hosts page shows `main` for the agent, and live numbers come back. |

Use this install for all the checks below, except the fresh install.

### Fresh install

| Do | What you must see |
|---|---|
| Follow the [Quick Start](../../../self-hosting/README.md#quick-start) and the [sign-in guide](../../../self-hosting/sign-in.md) on an empty machine. | The app opens over HTTPS, and you can sign in. |
| Add a Docker host and deploy a stack to it. | The host is healthy, and the stack's container runs. |

### Sign-in

| Do | What you must see |
|---|---|
| Open the app in a private window. | The sign-in page, and no data. |
| Sign in as an admin, an operator and a viewer. | The viewer can open the pages, but can't deploy or change a host. |
| Sign out. | The sign-in page. The browser's back button shows no data. |

### Hosts

| Do | What you must see |
|---|---|
| Press **Add Docker host** and follow the dialog. | The host is healthy, its address starts with `https://`, and its containers are on the Docker page. |
| Press **Add ZFS node** and follow the dialog. | The node's pools are on the ZFS page, with live numbers. |
| Press **Add cluster** and follow the dialog. | The cluster's machines are on the Proxmox page, with live numbers. |

### Stacks

| Do | What you must see |
|---|---|
| Create a stack with a secret, and deploy it. | The container runs and has the secret's value. |
| Change the compose file, press **Save & Commit**, then **Deploy**. | The container has the change. |
| Roll back to the first deploy on the **Deploys** tab. | The container is as it was before the change. |
| Stop and restart a container on the **Containers** tab. | Its state changes on the page without a reload. |
| Turn on **Auto Deploy** in a stack's settings, clone the [git repository](../../../docs/git-stacks-repo.md), and push a change to that stack. | The push is accepted, and the stack deploys by itself. |
| Push an image name that doesn't exist, then push the right one again. | The first deploy fails and names the image. The second one succeeds. |
| Edit a stack's compose file directly on the host. | The app shows that the stack differs, and can put it right. |
| Press **Teardown**. | The containers are gone, and the stack is still in the list. |
| Delete a stack with its containers. | Both are gone. |

### Image update

On the agent's machine, give an old image the newest tag. Then deploy a stack that uses `nginx:alpine`:

```bash
docker pull nginx:1.27-alpine
docker tag nginx:1.27-alpine nginx:alpine
```

| Do | What you must see |
|---|---|
| Press **Check for updates** on the **Containers** tab. | The app says that an update is available. |
| Press **Update images**. | The container runs the new image, and the notice is gone. |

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
| Restart `web` during a deploy that takes at least 30 seconds. | The stack page shows how the deploy ended. It doesn't stay in progress, and the next deploy works. |
| Restart the app's whole machine. | The app comes back by itself, with all its data. |

### Phone size

Use a phone, or a browser window of 360 x 640 and then 640 x 360.

| Do | What you must see |
|---|---|
| Open Docker, Stacks, one stack, ZFS, Proxmox, Hosts and Settings. | No page is wider than the screen, and nothing covers a button. |
| Edit a compose file, save it and deploy. | You can read the file and reach every button. |
| Open a log and a terminal, scroll them, and close them. | The text scrolls, and the close button is always in reach. |

### Errors in the logs

Do this last.

| Do | What you must see |
|---|---|
| Read the logs of `web`, `worker`, `postgres`, the agent and `socket-proxy`. | No errors, apart from the ones your own steps caused, such as the restarts and the wrong image name. |
| Repeat a few steps with the browser's console open. | No errors. |

## After the release

These checks need the published images.

| Do | What you must see |
|---|---|
| Open the [releases page](https://github.com/jaredglaser/homelab-manager/releases). | The new version, with what users must do. |
| Install the release before it, then follow the update guide. | The app runs the new version, and everything you set up is still there. |
| Press **Update agent** if the new version is a patch. Otherwise update the agent as the guide says. | The Hosts page shows the new version within a few minutes, and live numbers come back. |
| Follow the Quick Start on an empty machine, and add a Docker host. | The app and the agent run the new version. |
