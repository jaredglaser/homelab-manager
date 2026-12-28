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

Authentication uses per-user git tokens. Generate one in **Settings → Auth Management → Generate Token** (available to admins and operators). Tokens belong to a signed-in user, so git access does not work with `AUTH_DISABLED=true`. The token is stored encrypted (JWE, master keyring) in the `git_tokens` table and shown once at creation. Pushes require the token's owner to have the `admin` or `operator` role. Admins see and can revoke every user's token. Operators see and revoke only their own.

### Clone

```bash
git clone http://localhost:3000/api/git/stacks stacks
```

When prompted for credentials, use any username and your git token as the password. Or configure the token in the URL:

```bash
git clone http://x:<your-git-token>@localhost:3000/api/git/stacks ~/stacks
```

> **Note:** The `x` username is ignored; only the password (token) matters.

### Adding a Stack

1. Clone the repo (see above)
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

3. Register the stack in the manifest:

```bash
cat > manifest.yaml << 'EOF'
stacks:
  my-app:
    host: localhost
    autoDeploy: false
EOF
```

4. Commit and push:

```bash
git add -A
git commit -m "Add my-app stack"
git push
```

The push triggers the post-receive hook, which dispatches to the deploy pipeline. If `autoDeploy: true`, the pipeline resolves secrets and sends the compose file to the agent on the specified host. If `autoDeploy: false`, the stack appears on the stacks page as "pending" and can be deployed manually from the UI. Pipeline errors do not block the push; check server logs for deploy failures.

### Manifest Format

```yaml
stacks:
  <stack-name>:
    host: <managed-host-name>    # Must match a host added via the UI
    autoDeploy: true|false       # Auto-deploy on push, or require manual deploy
```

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
Check that the stack is listed in `manifest.yaml` and the `host` value matches a managed host name.

**Push succeeds but stack doesn't deploy**
Pipeline errors are caught and logged without blocking the push. Check the server logs for deploy failures (secret resolution, agent connectivity, etc.).
