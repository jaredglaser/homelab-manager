# Stacks with git

Homelab Manager keeps your stacks in its own git repository. You can clone it, edit the files with your own tools, and deploy with `git push`. You need no other git server.

This needs [sign-in](sign-in.md) and the operator or admin role.

## Clone the repository

1. In Homelab Manager, open **Settings**. Under **Auth Management**, go to **Git Tokens** and press **Generate Token**. Copy the token, because you see it only once.
2. Clone the repository, with the address where you open Homelab Manager:

   ```bash
   git clone https://homelab.example.com/api/git/stacks
   ```

3. Git asks for a username and a password. Enter any username, and the token as the password.

## Add a stack

1. Get the newest version, because changes in the app are commits too:

   ```bash
   cd stacks
   git pull
   ```

2. Create a folder with the name of the stack, and put its Compose file there as `docker-compose.yml`:

   ```yaml
   services:
     app:
       image: caddy:2-alpine
       ports:
         - "8082:80"
       restart: unless-stopped
   ```

3. Add the stack to `manifest.yaml`. Keep the stacks that are already there.

   ```yaml
   stacks:
     my-app:
       host: homeserver
       autoDeploy: true
   ```

   In a new repository the file says `stacks: {}`. Remove the `{}`.

4. Commit and push:

   ```bash
   git add -A
   git commit -m "Add my-app"
   git push
   ```

With `autoDeploy: true`, the stack is deployed right away. `git push` doesn't tell you if the deploy fails, so look at the stack's **Deploys** tab in the app.

## The manifest

`manifest.yaml` lists every stack:

| Key | Meaning |
|---|---|
| The stack's name | The same as its folder |
| `host` | The name of a Docker host on the **Hosts** page |
| `autoDeploy` | `true` deploys on every push that changes the stack's folder. `false` waits until you press **Approve** on the **Deploys** tab. Without this line, it is `false`. |

A push that changes only `manifest.yaml` deploys nothing.

If you remove a stack from the file, Homelab Manager no longer manages it, but its containers keep running. When you remove the last one, write `stacks: {}`.

## Move a stack to another host

Volumes don't move with the stack, so copy your data yourself.

1. On the **Deploys** tab, approve or reject a deploy that is waiting.
2. Press **Teardown**, which stops the stack on the old host.
3. Change `host` in `manifest.yaml`, commit and push.
4. Reload the stack's page, check that it names the new host, and press **Deploy**.

The Stacks page then lists the copy on the old host as **Untracked**, because its files are still there.

## If something goes wrong

| What you see | What to do |
|---|---|
| `git push` is rejected | Someone changed a stack in the app. Run `git pull --rebase`, then push again. |
| Git says `401` or asks for the password again | The token is wrong or was revoked. Generate a new one. |
| Git says `403` | The person who created the token is no longer an operator or admin. |
| The stack isn't in the app after the push | Check that `manifest.yaml` lists it, and that you pushed the branch `main`. |
| The stack is there, but nothing was deployed | Look at its **Deploys** tab. A deploy with **Pending approval** waits for **Approve**, and a failed one shows why. If the tab is empty, the push changed no file in the stack's folder, or the `host` in `manifest.yaml` doesn't exist. Correct the name, push, reload the page and press **Deploy**. |
| The Stacks page says "Failed to load stacks" | `manifest.yaml` has a mistake, such as a `{}` that is still there, two `stacks:` lines or a misspelled key. Correct it and push. Then open each stack that you changed and press **Deploy**. |
