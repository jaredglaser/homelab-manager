# Self-Hosting homelab-manager

A real-time monitoring dashboard for Docker containers, ZFS pools, and Proxmox VE clusters.

> [!WARNING]
> **Stack management and agent functionality are currently unstable and under active development.** Expect breaking changes, incomplete features, and rough edges. Use at your own risk.

> [!WARNING]
> **Do not expose this dashboard to the public internet.** The dashboard ships with built-in OIDC authentication (on by default), but the service is not hardened for untrusted networks. Keep it on your LAN, and ideally isolate it further with a dedicated lab VLAN or a firewall rule that restricts access to specific hosts.
>
> For remote access, use a VPN tunnel back to your home network rather than port-forwarding. [Tailscale](https://tailscale.com) and [WireGuard](https://www.wireguard.com) are both solid options: install the client on your phone or laptop, connect to your homelab's VPN, and access the dashboard at its local IP as if you were home.

<!-- x-release-please-start-version -->
> [!IMPORTANT]
> The guide on `main` also covers changes that are not released yet. To install the latest release, do step 1 of the Quick Start below, then continue with step 2 in [the guide of that release](https://github.com/jaredglaser/homelab-manager/blob/v0.3.0/self-hosting/README.md). If something there does not work, look it up here: [Setting up Pocket ID](#setting-up-pocket-id), [Reverse Proxy](#reverse-proxy) and [Troubleshooting](#troubleshooting) have fixes for that release too.
<!-- x-release-please-end -->

## Prerequisites

- [Docker](https://docs.docker.com/get-docker/) 24+
- [Docker Compose](https://docs.docker.com/compose/install/) v2.20+, on the dashboard host and on every agent host. The legacy `docker-compose` v1 cannot run the generated agent stack.

## Quick Start

**1. Download the compose file**

<!-- x-release-please-start-version -->
```bash
curl -fO https://raw.githubusercontent.com/jaredglaser/homelab-manager/v0.3.0/self-hosting/docker-compose.yml
```
<!-- x-release-please-end -->

If the version in this command is not on the [releases page](https://github.com/jaredglaser/homelab-manager/releases) yet, its images are still being published. Wait until it is there.

**2. Create a `.env` file**

Copy the base template below into a `.env` file in the same directory and fill in your values:

```env
# PostgreSQL
POSTGRES_DB=homelab
POSTGRES_USER=homelab
POSTGRES_PASSWORD=changeme   # change this before the first start, later it has no effect on the database

# Master encryption key for stack secrets and per-agent keypairs
# Generate with: openssl rand -base64 32
MASTER_KEY=changeme          # replace with a generated key
```

**3. Choose an authentication path**

Authentication is on by default and must be configured before the dashboard is usable. Pick one:

**Path A: OIDC login (recommended).** Set up an OIDC provider and add its values to `.env`:

```env
OIDC_ISSUER_URL=https://id.example.com
OIDC_CLIENT_ID=homelab-manager
OIDC_CLIENT_SECRET=your-client-secret
OIDC_REDIRECT_URI=https://homelab.example.com/api/auth/callback
```

The dashboard is designed and tested with [Pocket ID](https://github.com/pocket-id/pocket-id), a lightweight OIDC/passkey provider built for homelabs, but works with any OIDC issuer. [Set up sign-in with Pocket ID](sign-in.md) shows every step with pictures, including the names and HTTPS it needs. Do it before your first login; skipping the group setup locks you out at a "denied" page.

**Path B: no login, trusted network only.** Explicitly opt out of authentication:

```env
AUTH_DISABLED=true
```

With auth disabled, anyone who can reach the port can view your infrastructure and change settings. Only use this on an isolated network you trust (see the warning above). Pushing to the built-in git repository does not work without login, because git tokens belong to a signed-in user.

**4. Start**

```bash
docker compose up -d
```

Open `http://<your-server-ip>:3000` (or whichever port you set via `WEB_PORT`). The worker applies database migrations on its first start, which can take a minute or more on a slow disk. The web container can report healthy before the worker finishes, so an early page load may show an empty dashboard. Watch `docker compose logs -f worker` until it prints `[Migrations] All migrations completed successfully`. `Ctrl-C` exits the log view without stopping anything.

**5. Stop**

```bash
docker compose down
```

Data is persisted in Docker volumes (`pgdata`, `git-repos`) and survives restarts. To wipe everything:

```bash
docker compose down -v
```

> **Running a second copy of this stack** (e.g. a throwaway `main`-tag test): use a separate directory with its own `.env` copy (or `docker compose -p <name>`) and a distinct `WEB_PORT`. Volumes are project-scoped, so `docker compose down -v` in one project never touches the other. Containers are named `<project>-<service>-1` after the project.

---

## Services

| Service | Image | Description |
|---------|-------|-------------|
| `postgres` | `timescale/timescaledb:latest-pg16` | Time-series database (raw stats kept 24 hours, 1-minute aggregates 30 days, 1-hour aggregates forever; automatic compression per tier). Runs with `synchronous_commit=off` - up to ~200ms of stats can be lost on a hard crash, which is acceptable for monitoring data where transaction latency matters more than durability. |
| `worker` | `ghcr.io/jaredglaser/homelab-manager-worker` | Background collector - connects to agent sidecars (Docker), reads ZFS nodes over SSH and polls Proxmox, writes stats to TimescaleDB. Also applies database migrations on startup. |
| `web` | `ghcr.io/jaredglaser/homelab-manager-web` | Dashboard UI and API server. Streams stats from TimescaleDB to connected clients over the `/api/mux` WebSocket. |

Two more images run on **monitored hosts** (not in this compose file). The Add Host wizard generates a compose stack for them during enrollment:

| Image | Description |
|-------|-------------|
| `ghcr.io/jaredglaser/homelab-manager-agent` | Agent sidecar deployed on each monitored Docker host |
| `lscr.io/linuxserver/socket-proxy:latest` | Restricted Docker socket proxy (API allowlist - the socket is mounted read-only, with grants for the specific write operations the agent needs), deployed only on hosts with the Docker capability. The agent talks to Docker through it instead of getting the raw socket |

### Image tags

> **Note:** Images are published to GitHub Container Registry ([web](https://github.com/jaredglaser/homelab-manager/pkgs/container/homelab-manager-web), [worker](https://github.com/jaredglaser/homelab-manager/pkgs/container/homelab-manager-worker), [agent](https://github.com/jaredglaser/homelab-manager/pkgs/container/homelab-manager-agent)) on every release tag and on every push to `main`. The project is on its `0.x` line, which makes no compatibility promise: a minor bump may change the agent protocol or the database schema.

| Tag | Built from | Use it for |
|-----|-----------|-----------|
| `latest` | the newest stable release | Normal self-hosting. Prereleases do not advance it, so it stays on the prior stable until the next stable is cut. |
| `0.3` | the newest `v0.3.x` release | Staying on the current minor line and taking its patches automatically. |
| `0.2` | the newest `v0.2.x` release | Staying one minor behind on purpose, or pinning before an upgrade you don't trust. Note: once a bad release has run, there is no downgrade path (its worker already applied migrations) - recover from a backup instead. |
| `0.3.0` | `v0.3.0` | Pinning to an exact release - to pin before upgrading, or to roll back a release that has not run yet (there is no downgrade path after one has). |
| `main` | every push to `main` | Early access to work that has not been released yet. Expect breakage; run it on a throwaway stack, not your only one. |
| `<short-sha>` | any push to `main` or a release tag | Pinning to an exact build. |

Tag examples show the current stable minor. The GHCR package pages are authoritative if they lag.

Set `HLM_IMAGE_TAG` in your `.env` to move the whole stack at once. Each version has its own compose file, so download the matching one too: in the command from step 1 of the Quick Start, replace the version with `main` or with the release, such as `v0.2.4`. For a tag such as `0.3`, use the newest `v0.3.x` on the [releases page](https://github.com/jaredglaser/homelab-manager/releases).

```env
HLM_IMAGE_TAG=main
```

Mixing tags across images is not tested, and one mismatch in particular breaks the dashboard: only the `worker` applies database migrations, so a `web:main` running against a `worker:latest` that has not applied a newer schema fails every write it attempts. Use the one variable rather than editing image lines.

The `web` image knows which release it was built from, so the Add Host wizard on a `v0.N.x` dashboard generates an agent stack pinned to `ghcr.io/jaredglaser/homelab-manager-agent:0.N` - the same minor line as the dashboard. The agent takes patches but never crosses into the next minor, where the agent protocol is allowed to change. A `main` dashboard pins new agents to `main`. Hosts you enrolled before a tag change keep whatever tag their own `.env` pins.

Each agent reports the image it is running, so the **Hosts** page, under **Docker hosts**, shows every host's tag next to its version and flags the ones that do not match the dashboard. The notice names the tag the dashboard expects. To move a flagged host, set `AGENT_IMAGE` in the `.env` on that host to that tag:

```env
AGENT_IMAGE=ghcr.io/jaredglaser/homelab-manager-agent:0.N   # same minor line as your dashboard
```

Then run `docker compose up -d` in the agent stack directory.

A host shows no tag until it has completed one health check against an agent new enough to report one. An agent works this out from the `AGENT_IMAGE` environment variable the generated compose passes it, falling back to inspecting its own container over the Docker socket.

Hosts enrolled before this existed have no `AGENT_IMAGE` line in their compose file. They recover on their own through the self-inspection fallback.

---

## Configuration

All configuration is done via environment variables in your `.env` file. The compose file forwards each documented variable to the container that reads it; if you add variables beyond the ones listed here (for example an extra `MASTER_KEY_<KID>` during key rotation), you must also add them to the matching service's `environment:` block, because Compose does not pass arbitrary `.env` keys through on its own.

### Required

| Variable | Description |
|----------|-------------|
| `POSTGRES_DB` | Database name |
| `POSTGRES_USER` | Database user |
| `POSTGRES_PASSWORD` | Database password |
| `MASTER_KEY` or `MASTER_KEY_FILE` | Base64-encoded 256-bit key for at-rest encryption of stack secrets, agent keypairs, git tokens, Proxmox token secrets and ZFS node keys. Set exactly one. Generate with `openssl rand -base64 32`. `MASTER_KEY_FILE` points at a file *inside the container*, so it also requires adding a matching volume mount to the `worker` and `web` services in the compose file. See [Master Key Rotation](#master-key-rotation) and [Backup and Restore](#backup-and-restore) before you rely on it: losing this key permanently orphans everything encrypted with it. |

### Web Server

| Variable | Default | Description |
|----------|---------|-------------|
| `WEB_PORT` | `3000` | Host port for the dashboard |

### Authentication (OIDC)

On by default. Configure an OIDC provider (designed and tested with [Pocket ID](https://github.com/pocket-id/pocket-id), but works with any OIDC issuer), or set `AUTH_DISABLED=true` to opt out on a trusted network. The opt-out is deliberate: an unrecognized `AUTH_DISABLED` value or the removed legacy `AUTH_ENABLED` variable fails startup instead of silently opening the app. With auth disabled, every request runs as a synthetic admin and the dashboard relies on network isolation (see the warning above).

| Variable | Default | Description |
|----------|---------|-------------|
| `AUTH_DISABLED` | unset (auth required) | Set to `true` (or `1`/`yes`/`on`) to disable OIDC login for all routes and the `/api/mux` WebSocket |
| `OIDC_ISSUER_URL` | - | OIDC issuer URL, used for discovery (e.g. `https://id.example.com`) |
| `OIDC_CLIENT_ID` | - | OIDC client ID registered with your provider |
| `OIDC_CLIENT_SECRET` | - | OIDC client secret. Not validated at startup; a missing or wrong secret surfaces as a failed login attempt, so test a login after changing it. |
| `OIDC_REDIRECT_URI` | - | Callback URL pointing at **this dashboard**, always ending in `/api/auth/callback` (e.g. `https://homelab.example.com/api/auth/callback`). This is not a URL on your OIDC provider. It must exactly match the callback URL registered in the provider. |
| `SESSION_TTL_HOURS` | `8` | Session cookie lifetime |
| `OIDC_ROLE_ADMIN` | `homelab-admins` | OIDC group claim that maps to the `admin` role |
| `OIDC_ROLE_OPERATOR` | `homelab-operators` | OIDC group claim that maps to the `operator` role |
| `OIDC_ROLE_VIEWER` | `homelab-viewers` | OIDC group claim that maps to the `viewer` role |

Roles come from the provider's `groups` claim (the app requests the `openid profile email groups` scopes and reads groups from both the userinfo endpoint and the ID token). A user whose groups match none of the three role mappings is denied access entirely. There is no bootstrap admin: get the group membership right in the provider before the first login.

#### Setting up Pocket ID

New to Pocket ID? [Set up sign-in with Pocket ID](sign-in.md) shows every step with pictures. This is the short version, and the same shape applies to other providers.

1. **Create the role groups.** In the Pocket ID admin UI, create user groups matching your role mapping (by default `homelab-admins`, `homelab-operators`, `homelab-viewers`; only the ones you need). Assign your user to the right group, e.g. `homelab-admins` for the admin role. Check each group's **Name**: Pocket ID fills it in from the friendly name with underscores (`homelab_admins`), and the dashboard needs `homelab-admins`.
2. **Create an OIDC client** for the dashboard. Set its callback URL to your dashboard's callback: `http(s)://<dashboard-host>/api/auth/callback`. This exact value also goes into `OIDC_REDIRECT_URI`. A common mistake is pointing `OIDC_REDIRECT_URI` at the provider (e.g. an `/authorize` URL); it must point at the dashboard.

   Also add `http(s)://<dashboard-host>/login` as a logout callback URL. In Pocket ID, the field is under **Advanced** on the client's page. Without it, **Log out** ends on a page of the provider instead of Homelab Manager. Other providers may call it a post-logout redirect URI.

   **Callback URL with `http://`:** from version 3.0.0 on, Pocket ID saves it but refuses the sign-in, unless the host is `localhost` or a loopback address such as `127.0.0.1`. The browser then ends on an error instead of the dashboard, and Pocket ID's log says `HTTP callback URL rejected`. Serve the dashboard over HTTPS (see [Reverse Proxy](#reverse-proxy)), or set `ALLOW_INSECURE_CALLBACK_URLS=true` in Pocket ID's own environment and recreate its container. The setting turns the check off for every app that signs in through that Pocket ID. Over plain HTTP, someone on your network could read the dashboard's session cookie and use it to act as you.

3. **Allow your group on the client.** Pocket ID can restrict which user groups may use a client (new clients are restricted by default on recent versions). If your user's group is not allowed on the client, Pocket ID blocks the login with "You're not allowed to access this service." before the dashboard is ever involved. This client-access setting is separate from the role-mapping groups in step 1, even if you use the same group for both.
4. **Copy the client ID and secret** into `OIDC_CLIENT_ID` and `OIDC_CLIENT_SECRET`.
5. Set `OIDC_ISSUER_URL` to your Pocket ID base URL (e.g. `https://id.example.com`), then `docker compose up -d` and log in.

If login succeeds at the provider but the dashboard shows "You don't have access to this application", the OIDC handshake worked and the role mapping failed: your user's groups matched none of the `OIDC_ROLE_*` values. Fix the group's **Name** or membership in Pocket ID and log in again.

#### Provider with a private certificate

If your provider's certificate comes from your own CA, such as Caddy's `tls internal`, the sign-in page says that the certificate is not trusted. Give the web container the CA's root certificate:

1. Save the root certificate as `oidc-ca.crt` next to `docker-compose.yml`. Caddy keeps its own at `/data/caddy/pki/authorities/local/root.crt` in its container.
2. Create `docker-compose.override.yml` in the same directory. Compose reads it on its own:

   ```yaml
   services:
     web:
       environment:
         NODE_EXTRA_CA_CERTS: /etc/ssl/oidc-ca.crt
       volumes:
         - ./oidc-ca.crt:/etc/ssl/oidc-ca.crt:ro
   ```

3. Run `docker compose up -d`.

### Reverse Proxy

Any reverse proxy works. We recommend [Caddy](https://caddyserver.com/docs/), and [HTTPS with Caddy](https-with-caddy.md) shows how to set it up. Four dashboard-specific requirements:

- **Serve over HTTPS if you can.** The session cookie is only marked `Secure` when `OIDC_REDIRECT_URI` starts with `https://`, so an https reverse proxy plus an https redirect URI keeps the session cookie off plaintext connections.
- **Pass WebSockets through.** All live data uses one long-lived WebSocket at `/api/mux`. If the proxy does not upgrade it, pages load but show no data.
- **Pass the Host header through.** Over plain HTTP, the dashboard refuses calls whose Host differs from the browser's address, unless that address is the one in `OIDC_REDIRECT_URI`.
- **Forward client IPs.** The dashboard records `X-Forwarded-For` on login sessions for auditing.

Caddy, Traefik and Nginx Proxy Manager pass the Host header by default. In Nginx Proxy Manager, turn on **Websockets Support** for the host.

A complete nginx example, for `/etc/nginx/conf.d/homelab-manager.conf`. Replace the name, the certificate paths and the dashboard's address:

```nginx
map $http_upgrade $connection_upgrade {
    default upgrade;
    ''      close;
}

server {
    listen 80;
    server_name homelab.example.com;
    return 301 https://$host$request_uri;
}

server {
    listen 443 ssl;
    server_name homelab.example.com;

    ssl_certificate     /etc/nginx/certs/homelab.crt;
    ssl_certificate_key /etc/nginx/certs/homelab.key;

    # The largest git push the dashboard accepts
    client_max_body_size 50m;

    location / {
        proxy_pass http://<your-server-ip>:3000;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
        proxy_set_header Host $http_host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_buffering off;
        proxy_read_timeout 1h;
    }
}
```

**Keep the dashboard on your LAN.** A reverse proxy does not change the security posture described in the warning above. Do not route this dashboard through a public-facing proxy.

### Agent Environment

These variables are set on each **agent** container (not on the dashboard or worker). The Add Docker host dialog (**Hosts → Add Docker host**) generates a ready-to-use compose stack for the agent, including a Docker socket proxy, so you normally never write this by hand. The variables below are for reference when customizing the generated stack.

<!-- Generated from agent/src/env.ts. Change that file, then run: bun run env:example -->
| Variable | Default | Description |
|----------|---------|-------------|
| `AGENT_HOST_NAME` | - | **Required.** Must equal the host's name on the **Hosts** page, under **Docker hosts**. Tokens from the manager carry this name as the `aud` claim, so a token for one host is refused by another. The agent exits at startup if it is unset. Example: `my-docker-host` |
| `AGENT_TRUSTED_PUBKEY` | - | The manager's Ed25519 public key (JWK) that the agent checks requests against. The generated .env sets it. Set this or `AGENT_TRUSTED_PUBKEY_FILE`. Example: `{"kty":"OKP",...}` |
| `AGENT_TRUSTED_PUBKEY_FILE` | - | Path to a file that holds the public key. It wins when both are set. Example: `/run/secrets/agent-pubkey.json` |
| `AGENT_PORT` | `9090` | Port the agent listens on. |
| `DOCKER_HOST` | - | Docker endpoint the agent reads. Use the socket proxy from the generated compose file. The agent will not start without it. Example: `tcp://socket-proxy:2375` |
| `TLS_CERT_PATH` | - | Where the agent reads its certificate. The generated compose file sets it. Keep it as it is, because the agent writes the certificate there when the dashboard sets up TLS. Example: `/opt/homelab-manager/stacks/hlm-agent-tls/cert.pem` |
| `TLS_KEY_PATH` | - | Where the agent reads the certificate's key. Set both paths or neither: with only one, the agent stops at startup. Example: `/opt/homelab-manager/stacks/hlm-agent-tls/key.pem` |
| `AGENT_IMAGE` | - | The image the agent runs, so the dashboard can show which version each host is on. The generated .env sets it. Example: `ghcr.io/jaredglaser/homelab-manager-agent:latest` |
| `AGENT_CONTAINER_NAME` | `hlm-agent` | The agent's own container name, used when it updates itself. Change it only if you renamed the container. |
| `STACKS_DIR` | `/opt/homelab-manager/stacks` | Where stack files live inside the agent container. To move them on the host, change `HLM_STACKS_DIR` in the generated .env instead. |
<!-- End of the generated table -->

### Docker Monitoring

Docker monitoring works through agent sidecars. Deploy the agent container on each host you want to monitor, then add the host on the **Hosts** page with **Add Docker host**. The worker subscribes to the agent's SSE streams for stats and container inventory; no direct Docker socket access is required on the dashboard host.

> **Setup:** See the [Docker Stack Management](#docker-stack-management) section below for the agent deploy flow. The same agent serves both monitoring and deploy operations.

### ZFS Monitoring

The worker reads each ZFS node over SSH, with a key the app generates for that node. It runs two read-only commands and nothing else: `zpool_influxdb --no-histograms` once a second for the counters, and `zpool status -j --json-int` every 5 seconds for the layout, device groups, cache and spares. Both ship with OpenZFS 2.3 and 2.4 (Proxmox VE 9.0 to 9.3).

The worker and the dashboard both need to reach each node's SSH port: the worker collects, and the dashboard runs the connect and verify steps.

**Add a node:** on the **Hosts** page, under **ZFS nodes**, select **Add ZFS node** and enter a name, the node's address and its SSH port. The worker address is optional: when given, the node accepts the key only from that address (`from=` in `authorized_keys`).

The next step shows a setup script. Open a root shell on the node (SSH in as root, or the node's **Shell** in the Proxmox web interface), paste the script and press Enter. It:

- stops before changing anything if the node has no ed25519 host key (`ssh-keygen -A` creates one), if a user named `hlm` exists that the script did not create, or if `/var/lib/hlm`, `/var/lib/hlm/.ssh`, the dispatcher's directory or its parents is a link, not owned by root, or writable by other users;
- creates a system user `hlm` with no password, no login shell (its shell is the dispatcher below) and `nogroup` as its group;
- installs a dispatcher at `/usr/local/libexec/homelab-manager/zfs-read` that runs only the two commands above, with fixed arguments, and refuses everything else;
- writes one line to `/var/lib/hlm/.ssh/authorized_keys`: `restrict,command="/usr/local/libexec/homelab-manager/zfs-read"` and the app's public key, so the key cannot open a shell, allocate a terminal or forward ports. The home directory, `.ssh` and `authorized_keys` belong to root, so `hlm` cannot change them, and a stray `authorized_keys2` is deleted;
- installs `/etc/ssh/sshd_config.d/homelab-manager-hlm.conf`, a `Match User hlm` block that allows only that one key file and turns off forwarding, tunnels and terminals, checks it with `sshd -t`, and reloads sshd;
- prints the node's ed25519 host key fingerprint as its last line.

`hlm` is a dedicated user because Proxmox shares root's `authorized_keys` across the cluster. The read ioctls behind both commands need no privilege, and the kernel refuses pool actions (destroy, export, scrub) to a non-root user.

Then select **I ran it, connect**. The dashboard reads the host key without logging in and shows its fingerprint. Compare it with the last line of the setup script (or run `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` on the node) and confirm. The fingerprint is pinned, and the dashboard runs both commands once and lists the pools it found. Collection starts within a few seconds.

**When a node's host key changes**, the app reads nothing from it and the node shows a notice on the Hosts and ZFS pages. It retries every 5 minutes, so a node that comes back with the confirmed key collects again on its own. If you reinstalled the node, run the setup script again (its last line prints the new fingerprint) and select **Confirm new key** on the node's row. If you did not, something may be impersonating the node: do not confirm.

**Remove a node** from its row. Collection stops at once and its stored history is kept. To remove the app's access from the node as well, run these commands there as root after the removal. The dialog shows the same ones, and keeps them on screen after the removal until you close it:

```sh
sh <<'HLM_REMOVE'
{
# homelab-manager: removes what the setup script installed. Run as root.
set -eu
PATH="$PATH:/usr/local/sbin:/usr/sbin:/sbin"
export PATH
fail() {
  echo "$1" >&2
  exit 1
}
[ "$(id -u)" -eq 0 ] ||
  fail 'Run this as root. Switch to root with su -, or sudo -i where root has no password (as on'\
' Ubuntu), then paste it again.'
case "$(getent passwd hlm)" in
  ''|*:/usr/local/libexec/homelab-manager/zfs-read) ;;
  *) fail 'The user hlm does not have the shell the setup script gives it, so nothing was removed.
If hlm belongs to something else, leave it. If its shell was changed after the setup, run:
    usermod --shell /usr/local/libexec/homelab-manager/zfs-read hlm
Then paste this again.' ;;
esac

# Deletes a file, and one a stopped setup left beside it, only if it holds the setup script's text.
remove_ours() {
  for file in "$1" "$1.new"; do
    if grep -qsF "$2" "$file"; then rm -f "$file"; fi
  done
}

# The key goes first, so the app cannot connect again.
remove_ours /var/lib/hlm/.ssh/authorized_keys \
  'command="/usr/local/libexec/homelab-manager/zfs-read"'

# End the app's login session, then delete the user. No other process is ended.
if getent passwd hlm >/dev/null; then
  loginctl terminate-user hlm 2>/dev/null || true
fi
tries=0
while getent passwd hlm >/dev/null; do
  code=0
  why=$(userdel hlm 2>&1) || code=$?
  [ "$code" -ne 0 ] || break
  if [ "$code" -ne 8 ]; then
    echo "$why" >&2
    fail 'The user hlm was not deleted, for the reason above. Fix it, then paste this again.'
  fi
  tries=$((tries + 1))
  if [ "$tries" -ge 22 ]; then
    echo "$why" >&2
    fail 'A process still uses hlm, so the user was not deleted. It may be a read of a pool that'\
' hangs, so check zpool status. Once the process has ended, paste this again.'
  fi
  sleep 1
done

remove_ours /etc/ssh/sshd_config.d/homelab-manager-hlm.conf 'Installed by homelab-manager.'
remove_ours /usr/local/libexec/homelab-manager/zfs-read 'Installed by homelab-manager.'
rmdir /usr/local/libexec/homelab-manager /var/lib/hlm/.ssh /var/lib/hlm 2>/dev/null || true
for path in /usr/local/libexec/homelab-manager /var/lib/hlm \
  /etc/ssh/sshd_config.d/homelab-manager-hlm.conf; do
  if [ -e "$path" ] || [ -L "$path" ]; then
    echo "$path was left, because it is in use or its content is not from the setup script." >&2
  fi
done

# A stopped sshd reads its settings when it starts, so only a running one is reloaded.
reload_sshd() {
  for unit in ssh sshd; do
    if systemctl is-active --quiet "$unit" 2>/dev/null; then
      sshd -t && systemctl reload "$unit"
      return
    fi
  done
  echo 'If sshd is running, reload it to drop the hlm settings.' >&2
}
reload_sshd ||
  fail 'The hlm user and its files were removed, but sshd was not reloaded, for the reason above.'\
' Fix it, then reload sshd.'

echo "The app's access was removed from this node."
} </dev/null
HLM_REMOVE
```

They delete the key, end the app's open connection, and remove the `hlm` user, the dispatcher and the sshd settings file, then reload sshd. Other SSH connections and processes in containers are left alone. They change nothing if the `hlm` user is not the one the setup script created, and they leave and name what the script did not write. `/usr/local/libexec` stays too, even when it is empty. If a step cannot be done safely, they stop and say what to do.

### Proxmox VE Monitoring

Proxmox clusters are added on the **Hosts** page, under **Proxmox clusters** (admins only). Enter the address, port, token ID (`user@realm!token`) and token secret, use **Test connection** to check them, and save. The worker starts collecting within a few seconds, with no restart. One cluster can be added for now. The token secret is stored encrypted with `MASTER_KEY` and is never shown again: to change it, edit the cluster and enter the new one, or leave the field blank to keep it. A changed address, port or token ID needs the secret entered again.

Test connection runs from the web server. The worker connects on its own, and the Proxmox page and the cluster's row on the Hosts page show what the worker sees, so a worker on another network than the web server shows up there as unreachable.

Removing a cluster stops its collection within a few seconds. The stats already collected are kept, and retention drops them on its usual schedule.

> **Proxmox API token:** Create one via **Datacenter > Permissions > API Tokens**. The token needs `PVEAuditor` role (read-only) on `/` for cluster overview data. A token with **Privilege Separation** has no access until you give the role to the token itself: **Datacenter > Permissions > Add > API Token Permission**, with path `/`. The token's user needs the role on `/` too, unless it is `root@pam`.

> **`PROXMOX_*` variables** in `.env` are no longer read. See [Updating from 0.3](#updating-from-03).

### Docker Stack Management

Stack management lets you deploy and manage Docker Compose stacks on your hosts via the dashboard, either from the UI or by pushing to the built-in git repository at `/api/git/stacks`. Full repo, token, and manifest reference: [Git Stacks Repository](../docs/git-stacks-repo.md).

Two separate credentials are involved, neither of which is an env var:

- **Dashboard-to-agent:** each deploy request carries a short-lived JWT signed by a per-host Ed25519 keypair stored encrypted in the database; no token file is distributed to hosts.
- **Git pushes:** authenticated with per-user git tokens. Generate one in **Settings → Auth Management → Generate Token** (admins and operators, with the token shown once). Use it as the password on `git push`. Pushes require the `admin` or `operator` role. Operators manage only their own tokens, and admins see every user's tokens.

> **How it works:** Each managed Docker host runs a lightweight agent container that the dashboard communicates with for deploy operations. When you enroll a host, the dashboard generates an Ed25519 keypair, encrypts the private key with `MASTER_KEY`, and gives you the public JWK in the wizard-generated .env, which you deploy alongside the agent's compose file. Each deploy request carries a short-lived signed JWT, and the agent verifies it against the trusted public key.
>
> **Adding a host:** Use **Hosts → Add Docker host** in the dashboard. The dialog creates the host record and keypair when you enter the Compose file step. If you close it before verifying, the host stays in the list with **Finish setup**, which reopens it with the same files. The generated .env carries the real `AGENT_TRUSTED_PUBKEY`, which the compose references, so the agent boots already trusting the manager. The Verify step then provisions TLS for the agent and moves the connection to HTTPS.
>
> **Stacks directory:** the agent writes stack files to `${HLM_STACKS_DIR}` on the host (default `/opt/homelab-manager/stacks`). It must be a path on the host, so that the files survive when the agent container is recreated. The agent runs as a non-root user. Before the agent starts, the generated compose runs a one-shot `stacks-dir-init` service. If the agent user can't read and write the directory, it takes ownership. A directory the agent can already use is left as is. If the agent logs "Stacks directory is not writable" (for example on NFS with root_squash), run `chown "$(docker exec hlm-agent id -u):$(docker exec hlm-agent id -g)" /opt/homelab-manager/stacks` on the host. Deploy both generated files from the same wizard session. A compose from one run with an .env from another points the agent at a key no manager will sign with.

| Variable | Default | Description |
|----------|---------|-------------|
| `IMAGE_UPDATE_EXTRA_REGISTRIES` | - | Registries to check for image updates besides docker.io, ghcr.io, quay.io, gcr.io, registry.k8s.io and lscr.io, separated by commas. Each must answer over HTTPS and allow reading without a login. An invalid entry stops every check until you fix it. Example: `nas.lan:5000,registry.home.arpa` |
| `IMAGE_UPDATE_REFRESH_INTERVAL_MS` | `43200000` | How often to check every stack image for updates, in milliseconds (12 hours). With an invalid value the scheduled checks don't run. When a check fails, the last good result stays |

### Rotating a host keypair

Use the key icon on the host's row under **Docker hosts** on the **Hosts** page, then **Rotate keypair** (the button arms on the first press, then press it again to confirm). The dialog shows the new public JWK. Copy it into the agent's `AGENT_TRUSTED_PUBKEY` (or `AGENT_TRUSTED_PUBKEY_FILE`) in that machine's `.env` and recreate the agent container. Until you do, every authenticated call to that agent fails with 401: the dashboard signs with the new key immediately, and the agent still trusts the old one. The dialog stays open with the new key until you close it.

### PostgreSQL Connection

| Variable | Default | Description |
|----------|---------|-------------|
| `POSTGRES_SSL` | `false` | Enable TLS for the PostgreSQL connection |
| `POSTGRES_SSL_REJECT_UNAUTHORIZED` | `true` | Verify the server's TLS certificate. Set to `false` only for self-signed certificates. This disables chain validation and exposes the connection to MITM attacks. |
| `POSTGRES_POOL_SIZE` | `10` | Database connection pool size |

### Deploy Watchdog (optional)

Runs inside the web container; scans for deploys stuck `in_progress` (e.g. after a crash) and fails them.

| Variable | Default | Description |
|----------|---------|-------------|
| `DEPLOY_WATCHDOG_INTERVAL_MS` | `120000` | How often to scan for stuck deploys |
| `DEPLOY_WATCHDOG_TIMEOUT_MINUTES` | `20` | Deploys still `in_progress` past this threshold are failed |

### Worker Behavior

The worker always runs and applies database migrations on startup; individual collection sources are toggled per source.

| Variable | Default | Description |
|----------|---------|-------------|
| `WORKER_DOCKER_ENABLED` | `true` | Enable Docker stats collection. Default `true` in the compose file. The app itself treats unset as disabled. |
| `WORKER_COLLECTION_INTERVAL_MS` | `1000` | Collection interval in milliseconds |
| `WORKER_LOCALHOST_AGENT` | - | Docker-internal hostname to substitute for `localhost` agent URLs (e.g. `hlm-agent`). Set this when the worker and an agent container run on the same Docker host; without it, `localhost` agent URLs resolve to the worker container itself rather than the agent container. |

---

## Master Key Rotation

Encrypted columns use a versioned keyring so a new master key can be enrolled without breaking existing ciphertext. `MASTER_KEY` is treated as key ID `v1`; additional keys use `MASTER_KEY_<KID>` (e.g. `MASTER_KEY_v2`). The highest-ranked KID encrypts new secrets (`vN` KIDs compare numerically, so `v10` outranks `v9`); all loaded keys decrypt.

1. Generate a new key: `openssl rand -base64 32`
2. Add `MASTER_KEY_v2=<new-base64>` to `.env` (keep the old `MASTER_KEY` in place), **and** add `MASTER_KEY_v2: ${MASTER_KEY_v2:-}` to the `environment:` blocks of both the `web` and `worker` services in `docker-compose.yml`. Compose only forwards variables that the service block names.
3. Recreate the containers: `docker compose up -d`
4. Re-encrypt existing rows inside the web container:

   ```bash
   docker compose exec web bun run migrate-secrets --from v1 --to v2
   ```

   > This step depends on step 2: if `MASTER_KEY_v2` is not reaching the containers, the command exits non-zero with a Bun stack trace whose first line is `No key found for KID "v2"`. Before running it, confirm the key arrived: `docker compose exec web bun -e 'console.log(Boolean(process.env.MASTER_KEY_v2))'` should print `true`. The usual miss is the compose `environment:` block addition from step 2. A missing key fails before any row is written, so fixing step 2 and re-running is safe. If the run fails partway through, nothing is lost: rows already migrated decrypt with the new key and the rest with the old one (both keys are loaded during the rotation window), so just fix the cause and run the command again.

5. Remove the old key from `.env` (and its compose line if you added one), then `docker compose up -d` again.

The migration exits non-zero on any failure. Partially migrated rows are safe because both keys stay in the keyring during the rotation window. It covers `stack_secrets`, `agent_keypairs`, `git_tokens`, `proxmox_connections` and the ZFS node keys in `zfs_nodes`; active login sessions are not re-encrypted, so a login that predates the rotation may need to sign in again after step 5 removes the old key.

## Backup and Restore

Three things constitute a full backup:

1. **The database.** Either snapshot the `pgdata` volume while the stack is stopped (restoring a snapshot is stop-stack, restore volume, start-stack - the simplest full-restore path), or take a live dump:

   ```bash
   docker compose exec -T postgres sh -c 'pg_dump -U "$POSTGRES_USER" -Fc "$POSTGRES_DB"' > homelab.dump.tmp && mv homelab.dump.tmp homelab.dump
   ```

   Run this with the stack up and from the stack's directory - it writes `homelab.dump` to the current directory, so move it off-host along with your `.env`. The stderr warning about circular foreign-key constraints on TimescaleDB internals is expected and harmless. To run this from cron, prefix the command with `cd /path/to/stack &&` - `docker compose` resolves the project from the working directory.

2. **The git repos volume** (`git-repos`), which holds your stack definitions:

   ```bash
   docker compose run --rm --no-deps -T web sh -c 'test -f /data/repos/stacks.git/HEAD || { echo "No stacks repository found, nothing to back up." >&2; exit 1; }; tar czf - -C /data/repos .' > git-repos.tgz.tmp && mv git-repos.tgz.tmp git-repos.tgz
   ```

   Run it from the stack's directory too, and move `git-repos.tgz` off-host. The app creates the repository the first time you open the Stacks page.

3. **Your `.env`, especially `MASTER_KEY`,** your `docker-compose.yml`, and if you have them: `docker-compose.override.yml` and the files your compose files mount, such as `oidc-ca.crt` or the file behind `MASTER_KEY_FILE`.

The master key is not stored in the database. A database backup without the key is incomplete: stack secrets, every managed host's agent keypair, and all git tokens are encrypted with it and cannot be recovered if it is lost. You would have to re-enter all stack secrets, re-enroll every managed host, and regenerate git tokens. Store the key somewhere safe and separate from the database backup.

### Restore

| Backup file | Contains |
|---|---|
| `git-repos.tgz` | Your stacks: every compose file and its history |
| `homelab.dump` | The database: hosts, git tokens, stack secrets, settings, stats and deploy history |
| `.env` | Your configuration and the `MASTER_KEY` that decrypts the secrets in the database |

Copy the files you want to restore into the app's directory, next to `docker-compose.yml`, and run every command there. On a new machine, also put back `docker-compose.yml` and the other files from item 3 of the backup. Replace `<project>` with the name of that directory, or with the name you use with `-p`.

| To restore | Follow steps |
|---|---|
| Everything, for example on a new machine | 1, 2, 3, 4, 5 |
| Only the stacks | 2, 3, 5 |
| Only the database | 1, 2, 4, 5 |

1. **Put the `.env` back.** If the app still has an `.env` with the same `MASTER_KEY`, keep that one. With a different key the app cannot read the stack secrets, git tokens and agent keys in the database.

2. **Stop the app.** On a new machine the first command also creates the empty volumes.

   ```bash
   docker compose create --no-recreate
   docker compose stop
   ```

3. **Restore the stacks.** This replaces all stacks with the ones in `git-repos.tgz`. Every change since that backup is lost. If the archive is not a stacks backup, the command stops and deletes nothing.

   ```bash
   docker run --rm -v <project>_git-repos:/data -v "$PWD":/backup alpine sh -c 'tar tzf /backup/git-repos.tgz ./stacks.git/HEAD > /dev/null && find /data -mindepth 1 -delete && tar xzf /backup/git-repos.tgz -C /data'
   ```

4. **Restore the database.** This deletes the current database and loads `homelab.dump`. The first line checks that the dump can be read. If it fails, nothing is deleted. If a later line fails, fix the cause and run the whole block again.

   ```bash
   docker compose run --rm -T postgres pg_restore -f /dev/null < homelab.dump &&
   docker compose rm -sf postgres &&
   docker volume rm <project>_pgdata &&
   docker compose up -d --wait postgres &&
   docker compose exec -T postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "SELECT timescaledb_pre_restore();"' &&
   docker compose exec -T postgres sh -c 'pg_restore -U "$POSTGRES_USER" -d "$POSTGRES_DB"' < homelab.dump &&
   docker compose exec -T postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "SELECT timescaledb_post_restore();"'
   ```

5. **Start the app** and open the Stacks page.

   ```bash
   docker compose up -d
   ```

   Your stacks are listed again. If the page says "The stacks repository is not in its folder" instead, the app does not recognize the restored repository as its own. Follow [Start over](#start-over) to use it anyway.

If the database is lost and you have no backup of it, install the app as new, restore only the stacks, then add your hosts, git tokens and stack secrets again.

### Start over

The app remembers which stacks repository is its own. If the folder holds a different one, or none, the Stacks page says "The stacks repository is not in its folder" and the app refuses to change any stack. The usual cause is storage that is not mounted. In that case mount it, restart the web container and press **Check again**.

Start over only if the old repository is gone for good, or if you replaced or restored it. The app then forgets the old repository and uses what is in the folder now. Your hosts and deploy history stay.

1. Only if you want to use a git clone of your stacks: on the machine that has the clone, run

   ```bash
   git clone --bare <path-to-your-clone> stacks.git
   ```

   Copy the new `stacks.git` folder into the app's directory on the server and run this there, with `<project>` as in [Restore](#restore):

   ```bash
   docker run --rm -v <project>_git-repos:/data -v "$PWD":/backup alpine sh -c 'test -f /backup/stacks.git/HEAD && rm -rf /data/stacks.git && cp -r /backup/stacks.git /data/'
   ```

2. Make the app forget the old repository. The app must be running.

   ```bash
   docker compose exec -T postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "DELETE FROM stacks_repository;"'
   ```

3. Open the Stacks page. The app uses the repository in the folder, or creates an empty one if there is none. Containers that still run from a deleted repository are listed as untracked stacks, and you can adopt them.

If you mount your own folder instead of the volume, mount the folder that contains `stacks.git`, not `stacks.git` itself.

## Health Monitoring

The web service exposes an unauthenticated `GET /api/health` endpoint that verifies database reachability: `200 {"status":"ok","database":true}` when healthy, `503` otherwise. The compose file uses it for the `web` service's Docker healthcheck, and it is the right target for an external uptime monitor (e.g. Uptime Kuma). Neither the healthcheck nor `/api/health` reflects migration state - on first start the web container can report healthy while the worker is still applying migrations (see Quick Start).

```bash
curl http://<your-server-ip>:3000/api/health
```

---

## Full `.env` Example

```env
# PostgreSQL
POSTGRES_DB=homelab
POSTGRES_USER=homelab
POSTGRES_PASSWORD=a-strong-password-here

# Master encryption key (generate with: openssl rand -base64 32)
MASTER_KEY=a-long-base64-string-here

# Web Server
# WEB_PORT=3000

# Authentication: pick ONE path.
# Path A: OIDC login (recommended; see the Pocket ID walkthrough)
OIDC_ISSUER_URL=https://id.example.com
OIDC_CLIENT_ID=homelab-manager
OIDC_CLIENT_SECRET=your-client-secret
OIDC_REDIRECT_URI=https://homelab.example.com/api/auth/callback
# SESSION_TTL_HOURS=8
# OIDC_ROLE_ADMIN=homelab-admins
# OIDC_ROLE_OPERATOR=homelab-operators
# OIDC_ROLE_VIEWER=homelab-viewers
# Path B: no login, trusted network only (comment out the OIDC block above)
# AUTH_DISABLED=true

# Docker: no env vars needed. Add each host on the Hosts page with Add Docker host,
# and deploy the agent stack it generates on that host.

# ZFS: no env vars needed; add each node on the Hosts page under ZFS nodes
# and run the setup script it shows on the node.

# Proxmox VE: no env vars needed. Add the cluster on the Hosts page, under Proxmox clusters.

# Worker
# WORKER_DOCKER_ENABLED=true
# WORKER_COLLECTION_INTERVAL_MS=1000
# WORKER_LOCALHOST_AGENT=hlm-agent
```

---

## Updating

If you run 0.3, follow [Updating from 0.3](#updating-from-03). It tells you when to do the steps here.

[Back up](#backup-and-restore) first. The new version changes the database when it starts, and there is no way back to the old version without a backup.

Check that the version in step 1 of the current [Quick Start](https://github.com/jaredglaser/homelab-manager/blob/main/self-hosting/README.md#quick-start) is on the [releases page](https://github.com/jaredglaser/homelab-manager/releases). It appears there once its images are published. Until then, wait with the update. With `HLM_IMAGE_TAG=main`, skip this check.

Keep your compose file, because the download replaces it:

```bash
cp docker-compose.yml "docker-compose.$(date +%Y-%m-%d-%H%M%S).yml"
```

Then download the new version's compose file with the command from that step. If you set `HLM_IMAGE_TAG`, use the file of that tag, see [Image tags](#image-tags). Repeat the changes you made to the old file, such as a `MASTER_KEY_v2` line. Then pull the images and recreate the containers:

```bash
docker compose pull
docker compose up -d
```

The worker applies any pending database migrations when it starts, so it must come up as part of every update.

New versions are cut automatically: release-please keeps a standing release PR from the merged PR titles and merging it tags `vX.Y.Z`, publishes these images, and opens a GitHub Release with generated notes. See the [GitHub Releases page](https://github.com/jaredglaser/homelab-manager/releases) or [CHANGELOG.md](../CHANGELOG.md) for what changed in each version.

### Updating from 0.3

Homelab Manager 0.4 reads ZFS and Proxmox in a new way, so you add both again after the update. It also needs new agents, so update the app and every agent in one go.

**What you lose**

- ZFS and Proxmox history older than about 6 hours. Docker history stays.
- Display settings, such as the 12-hour clock and decimal places. Everyone starts from the defaults and now has their own.

**Before the update**

1. If you use ZFS, run `zfs version` on each ZFS machine. Homelab Manager now needs OpenZFS 2.3 or later, which comes with Proxmox VE 9. It can't read older versions.
2. If you changed the compose file to keep `git-repos` in your own folder or on a network share, check that it is mounted. If it isn't, the app starts with no stacks. In that case, mount it and follow [Start over](#start-over).
3. If a reverse proxy or script uses the container names `homelab-web`, `homelab-worker` or `homelab-db`, change it. The new names are `<project>-web-1`, `<project>-worker-1` and `<project>-postgres-1`, where `<project>` is the name of the app's directory. Your proxy must also pass the Host header through, see [Reverse Proxy](#reverse-proxy).

**Update**

4. If `HLM_IMAGE_TAG` in the app's `.env` is `0.3` or `0.3.0`, change it to `0.4`. Then back up and update the app with the steps under [Updating](#updating).
5. Update the agent on every Docker host. In the agent's directory on that host, set this line in `.env`:

   ```env
   AGENT_IMAGE=ghcr.io/jaredglaser/homelab-manager-agent:0.4
   ```

   Then run `docker compose up -d` there. Don't use **Update agent** for this step. It leaves the old version in `.env`, so 0.3 can come back later.

   If the agent on a machine was only for ZFS, it no longer starts. Run `docker compose down` in its directory instead, and remove the host on the **Hosts** page.
6. On the **Hosts** page, look at the address of each Docker host. If one starts with `http://`, the app shows no new data from it until you [turn on HTTPS](#turn-on-https-for-an-old-agent).

**Add ZFS and Proxmox again**

7. Add each ZFS machine on the **Hosts** page with **Add ZFS node**. See [ZFS Monitoring](#zfs-monitoring).
8. Add your Proxmox cluster on the **Hosts** page with **Add cluster**. Use the values of the `PROXMOX_*` lines in the app's `.env`.
9. Delete the `PROXMOX_*`, `WORKER_PROXMOX_ENABLED` and `WORKER_ZFS_ENABLED` lines from that `.env`. They no longer do anything.

New guides show how to open the app over HTTPS and how to sign in: [HTTPS with Caddy](https-with-caddy.md) and [Set up sign-in with Pocket ID](sign-in.md). The update needs neither.

#### Turn on HTTPS for an old agent

This is the connection between the app and the agent, not the address you open in the browser. Do it after the agent runs 0.4.

1. Open `docker-compose.yml` in the agent's directory. If these two lines are missing under `environment:` of the `agent` service, add them and run `docker compose up -d`:

   ```yaml
   TLS_CERT_PATH: /opt/homelab-manager/stacks/hlm-agent-tls/cert.pem
   TLS_KEY_PATH: /opt/homelab-manager/stacks/hlm-agent-tls/key.pem
   ```

2. Let the agent write its files. If you changed `HLM_STACKS_DIR` in the agent's `.env`, use that path at the end:

   ```bash
   chown "$(docker exec hlm-agent id -u):$(docker exec hlm-agent id -g)" /opt/homelab-manager/stacks
   ```

3. On the **Hosts** page, press **Rotate TLS** (the shield) on the host's row, then **Enroll over plain HTTP**. The question also talks about removed certificate files. Ignore that part, because this agent never had any. After about a minute the address starts with `https://`.

## Troubleshooting

**The sign-in page says that sign-in failed**
- The message names what to check. The full reason is in `docker compose logs web`, on the line with `Sign-in failed`. A wrong `OIDC_CLIENT_SECRET` only shows at sign-in, not at startup. For a certificate that is not trusted, see [Provider with a private certificate](#provider-with-a-private-certificate).

**Provider says "You're not allowed to access this service" (Pocket ID)**
- Your user's group is not allowed on the OIDC client in Pocket ID. Grant the group access on the client itself (or unrestrict the client). See step 3 of the [Pocket ID walkthrough](#setting-up-pocket-id).

**Dashboard says "You don't have access to this application"**
- The OIDC login worked, but none of your user's groups match `OIDC_ROLE_ADMIN`/`OPERATOR`/`VIEWER`. Fix the group's name or membership in the provider (and confirm the provider includes a `groups` claim), then log in again. `docker compose logs web` lists the groups that arrived and the ones the app expects, on the line with `Sign-in refused`.

**Pages load behind a reverse proxy, but say "Live data does not reach this page"**
- The proxy does not pass WebSockets through. See [Reverse Proxy](#reverse-proxy).

**Dashboard shows no data**
- Check the worker logs: `docker compose logs -f worker`
- Verify the target host is reachable from the worker container. The image ships no `ping`, so use these instead:
  - DNS resolution (use a hostname - IP addresses do not involve DNS): `docker compose exec worker getent hosts <host>`
  - HTTP reachability (any status, even 4xx/5xx, proves the network path is fine): `docker compose exec worker bun -e 'fetch("http://<agent-ip>:9090/health").then(r => console.log("status", r.status)).catch(e => { console.error("unreachable:", e.message); process.exit(1); })`
  - A DNS failure prints `getaddrinfo ENOTFOUND ...`. Other connection failures print Bun's connection-error message (e.g. "Unable to connect"). A TLS/certificate error (Proxmox on port 8006 with its self-signed default certificate, or a TLS-enabled agent) also proves the network path is fine - only DNS and connection failures indicate a network problem. Agents listen on 9090, Proxmox on 8006.

**Stack fails with `required variable POSTGRES_... is missing a value`**
- Your `.env` is missing or missing keys - Compose refuses to parse the stack instead of starting a broken database. Recreate `.env` from the template in Quick Start with your real values, then `docker compose up -d`. This applies to every `docker compose` command, not just `up`.
- If `.env` is complete and a `postgres` container still comes up unhealthy, that is a different failure - see the next entry.

**`password authentication failed for user`**
- PostgreSQL keeps the password from its first start, so a new `POSTGRES_PASSWORD` in `.env` does not match it. Put the old one back, or give the database the new one with this command, then run `docker compose up -d`:

  ```bash
  docker compose exec postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "\\password"'
  ```

**Database connection errors**
- The web and worker services wait for the database to be healthy before starting, but if the DB is slow to initialize on first run, restart the failed service: `docker compose restart worker web`. This applies only once a valid `.env` exists - restarting cannot fix a database that never initialized (see the entry above).
- `docker compose ps` shows the web service's health state; `curl http://<ip>:3000/api/health` checks it from outside.

**Proxmox page shows no data**
- "Proxmox isn't set up" means no cluster is saved: add it on the Hosts page, under Proxmox clusters.
- "Can't read the saved token secret" means the worker lacks the master key the secret was saved with: give the worker the same `MASTER_KEY` (and any `MASTER_KEY_<KID>`) as the web server and restart it.
- Any other notice is the worker's own view of the cluster. When Test connection passes on the Hosts page but the Proxmox page says the worker can't reach Proxmox, the worker container cannot reach the address the web server can: check its network with the commands under **Dashboard shows no data**.

**Managed hosts aren't reachable / Stacks page shows no hosts**
- Verify the agent is running on the target host: `curl http://<agent-ip>:9090/health`
- Re-enroll the host via the wizard if the keypair is missing (e.g., after a fresh database).

**On v0.3.0, the agent keeps restarting after Add Host**

The generated compose file has a placeholder where the agent's key belongs.

1. Enter `http://<agent-ip>:9090` as the Agent URL, not `https://`. Press **Verify connection** once and let it fail, then reload **Settings**. Do not press Verify connection again, because it replaces the key each time.
2. Copy the public key from the key icon on the host's row. In the agent's `docker-compose.yml`, put it in place of `<AGENT_TRUSTED_PUBKEY ...>`, inside single quotes, and run `docker compose up -d`.
3. Let the agent write its files: `chown "$(docker exec hlm-agent id -u):$(docker exec hlm-agent id -g)" /opt/homelab-manager/stacks`
4. Press **Rotate TLS** on the host's row. It can show an error although it worked, so reload the page and check the host's health before you try again. If you entered an `https://` address in step 1, first change it to `http://` with the pencil icon.

### Agent TLS recovery: the manager lost its pinned certificate

If the manager's per-host certificate record is lost (for example, a database restored without it), the manager can no longer verify the agent's self-signed certificate, and provisioning cannot verify that host over its stored https URL. Recover manually:

1. SSH into the agent host and remove the certificate files: `rm /opt/homelab-manager/stacks/hlm-agent-tls/cert.pem /opt/homelab-manager/stacks/hlm-agent-tls/key.pem`. Then restart the agent so it re-reads its TLS state: `docker restart hlm-agent` (or `docker compose up -d` in the agent stack directory). The TLS decision is made once at startup, so removing those files from a running agent changes nothing until it restarts. An agent with no certificate serves plain HTTP, which is how the manager enrolls it.
2. Use **Rotate TLS** on the host's row under **Docker hosts** on the **Hosts** page. The dashboard finds the agent on plain HTTP and asks you to confirm: choose **Enroll over plain HTTP**. A host that was never verified is not asked: use **Finish setup** and **Verify connection**. The manager reaches the agent over `http://<agent-ip>:9090` by itself, enrolls a fresh certificate, and the agent restarts itself into TLS (an agent without Docker capability must be restarted manually: `docker restart hlm-agent`). The manager verifies HTTPS and puts the host's URL back to https.
3. The host's row shows the result when the enrollment ends, usually within a minute. Compare the fingerprint in the host's keypair dialog with the one the agent prints at startup (`docker logs hlm-agent`).

If provisioning reports that the agent did not serve the new certificate over HTTPS within the retry window, and the agent has no Docker capability (its logs say `Docker capability: disabled`) or runs an agent version too old to restart itself, restart it manually with `docker restart hlm-agent` and re-run provisioning.

**ZFS node shows no pools**
- Check that the node's host key is confirmed and that its notice on the Hosts page does not name a problem.
- "refused the app's key": run the setup script on the node, then press **Check** on its row on the Hosts page. Without that, the app tries again by itself every 5 minutes. Running the script again is safe and replaces the key line.
- "missing zpool_influxdb": update `zfsutils-linux`. The dispatcher looks for it at `/bin/zpool_influxdb` and `/usr/lib/zfs-linux/zpool_influxdb`.
- "stopped answering ZFS reads": a pool may be suspended or a disk hanging. Check `zpool status` on the node. The worker keeps the session and waits for the answer, writing no samples until it arrives.

**Port conflict on 3000**
- Set `WEB_PORT` to any available port in your `.env`.
