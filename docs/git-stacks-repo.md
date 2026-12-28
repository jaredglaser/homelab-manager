# Git Stacks Repository

homelab-manager stores Docker Compose stack definitions in an in-app bare git repository. This repo is managed by isomorphic-git inside the web server container, so you don't need an external git server.

## How It Works

- The repo is created on the first visit to Stacks or the first git request
- Location: `$GIT_REPOS_DIR/stacks.git` (default `/data/repos/stacks.git`)
- Contains a `manifest.yaml` (lists stacks and deploy settings) and per-stack `<stack-name>/docker-compose.yml` files
- Pushes to the repo trigger the deploy pipeline (post-receive hook diffs commits, identifies changed stacks, builds deploy requests)

## Connecting to the Repo

The repo is accessible via Git HTTP smart protocol at:

```
http://localhost:3000/api/git/stacks
```

Authentication uses per-user git tokens. Generate one in **Settings → Auth Management → Generate Git Token** (available to admins and operators). The token is stored encrypted (JWE, master keyring) in the `git_tokens` table and shown once at creation. Pushes require the token's owner to have the `admin` or `operator` role. Admins see and can revoke every user's token. Operators see and revoke only their own.

### Clone

```bash
git clone http://localhost:3000/api/git/stacks ~/stacks
```

When prompted for credentials, use any username and your git token as the password. Or configure the token in the URL:

```bash
git clone http://x:<your-git-token>@localhost:3000/api/git/stacks ~/stacks
```

> **Note:** The `x` username is ignored; only the password (token) matters.

### Adding a Stack

1. Clone the repo (see above). In a clone you already have, run `git pull` first: changes made in the app are commits in this repo too, and without them your push is rejected
2. Create a directory for your stack and add a compose file:

```bash
cd ~/stacks
mkdir my-app
cat > my-app/docker-compose.yml << 'EOF'
services:
  app:
    image: caddy:2-alpine
    ports:
      - "8082:80"
    restart: unless-stopped
EOF
```

3. Open `manifest.yaml` in an editor and add the stack under `stacks:`. A new repository holds only `stacks: {}`, so remove the `{}` first. With one stack already there, the file then looks like this:

```yaml
stacks:
  existing-app:            # already there, leave it as it is
    host: homeserver
    autoDeploy: true
  my-app:                  # new, the name of the directory
    host: homeserver       # the host's name on the Hosts page
    autoDeploy: false
```

Keep every stack that is already listed. A stack that is missing from this file disappears from the app, while its containers keep running. If you remove the last stack, write `stacks: {}` again.

4. Commit and push:

```bash
git add -A
git commit -m "Add my-app stack"
git push
```

The push starts a deploy for each listed stack with a change in its own directory:

- With `autoDeploy: true`, the app sends the compose file to the host right away.
- With `autoDeploy: false`, the deploy waits for you. Open the stack in the app, go to **Deploys** and press **Approve**.

`git push` succeeds even when a deploy fails, and does not show the failure. Look for the result in the stack's **Deploys** tab.

### Manifest Format

```yaml
stacks:
  <stack-name>:
    host: <host-name>            # The name of a Docker host on the Hosts page
    autoDeploy: true|false       # Deploy on push, or wait for approval (default: false)
```

The file accepts no other keys.

### Changing the Host or `autoDeploy`

A push that changes only `manifest.yaml` does not deploy anything.

- **`autoDeploy`:** the new value applies from the next push that changes a file in the stack's directory. A deploy that is already waiting for approval keeps waiting, and later pushes for that stack wait behind it. **Approve** starts the waiting deploy. The newest push follows after it, and with `autoDeploy: false` it needs its own **Approve**.
- **`host`:** after the push, open the stack and press **Deploy** to start it on the new host. The containers on the old host keep running, so press **Teardown** before you change the host. If you already changed it, use **Tear down on host** next to the old copy, which the Stacks page lists as **Untracked**. The old copy stays in that list after either teardown, because its compose file stays on the old host. Volumes are not moved to the new host.

## Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `GIT_REPOS_DIR` | `/data/repos` | Directory for bare git repos (inside the container) |

Git HTTP authentication does not use an env var: tokens are generated per user in the Settings UI and stored encrypted in the database.

## Local Development

When running with `bun dev` (web server locally), the git repo is created at `$GIT_REPOS_DIR/stacks.git` on your local filesystem. The default `/data/repos` may not be writable, so set it to a local path:

```env
GIT_REPOS_DIR="./data/repos"
```

The repo URL is the same: `http://localhost:3000/api/git/stacks`.

## Troubleshooting

**"Unauthorized" (401)**
Check that you're passing a valid git token generated in **Settings → Auth Management**. With curl: `curl -H "Authorization: Bearer <your-git-token>" http://localhost:3000/api/git/stacks/info/refs?service=git-upload-pack`. A 401 also occurs when the token was revoked. A `403 Forbidden` (not a 401) means the token is valid but its owner no longer holds a required role. Since git clients do not re-prompt on 403, check the token's owner before assuming the token itself is bad.

**Clone hangs or times out**
Ensure the web server is running and reachable.

**Push succeeds but stack doesn't appear**
Check that the stack is listed in `manifest.yaml` under `stacks:`, and that you pushed to the `main` branch.

**Stacks page says "Failed to load stacks" after a push**
`manifest.yaml` is probably not valid. Common causes are a leftover `{}` after `stacks:`, a second `stacks:` line, a `stacks:` with nothing under it, or a misspelled key. Nothing deploys until it is fixed. Correct the file and push again. That push does not deploy the stacks from the broken push, so open each of them and press **Deploy**.

**Push succeeds but stack doesn't deploy**
Check these in order:

1. The push changed a file in the stack's directory. A change to `manifest.yaml` alone does not deploy.
2. The stack's **Deploys** tab. A deploy with **Pending approval** waits for **Approve**, and a failed one shows its log.
3. The `host` value is the name of a Docker host on the Hosts page. With an unknown name the push leaves no entry in **Deploys**, but the Stacks page says "Host is not managed or is not Docker-capable" under **Stack Drift**. Correct the name, push, then open the stack and press **Deploy**.
