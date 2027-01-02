# Settings in `.env`

The app reads these settings from the `.env` file in its folder. After a change, run `docker compose up -d` there.

Hosts, ZFS machines and the Proxmox cluster have no settings here. You add them on the **Hosts** page.

## Required

| Variable | Description |
|----------|-------------|
| `POSTGRES_DB` | Name of the database |
| `POSTGRES_USER` | User of the database |
| `POSTGRES_PASSWORD` | Password of the database. It is set on the first start. To change it later, see [Troubleshooting](troubleshooting.md#password-authentication-failed-for-user). |
| `MASTER_KEY` | Encrypts the secrets that the app saves. Create one with `openssl rand -base64 32`. To replace it, see [Change the master key](master-key.md). |

## App

| Variable | Default | Description |
|----------|---------|-------------|
| `HLM_IMAGE_TAG` | `latest` | [Version of the app](updating/README.md#choose-a-version) |
| `WEB_PORT` | `3000` | Port where you open the app |

## Sign-in

[Sign-in with Pocket ID](sign-in.md) shows how to set these up. For other providers, see [Another provider](sign-in.md#another-provider).

| Variable | Default | Description |
|----------|---------|-------------|
| `OIDC_ISSUER_URL` | - | Address of your provider, such as `https://id.example.com` |
| `OIDC_CLIENT_ID` | - | Client ID from your provider |
| `OIDC_CLIENT_SECRET` | - | Client secret from your provider. If the client has none, enter any text. |
| `OIDC_REDIRECT_URI` | - | Address of this app with `/api/auth/callback` at the end, such as `https://homelab.example.com/api/auth/callback`. It must be the same as the callback URL in your provider. |
| `OIDC_ROLE_ADMIN` | `homelab-admins` | Group whose members are admins |
| `OIDC_ROLE_OPERATOR` | `homelab-operators` | Group whose members are operators |
| `OIDC_ROLE_VIEWER` | `homelab-viewers` | Group whose members are viewers |
| `SESSION_TTL_HOURS` | `8` | Hours until you have to sign in again |
| `AUTH_DISABLED` | - | `true` turns sign-in off. Everyone who can open the app is then an admin. |

## Image updates

| Variable | Default | Description |
|----------|---------|-------------|
| `IMAGE_UPDATE_EXTRA_REGISTRIES` | - | More registries to check for newer images, separated by commas, such as `nas.lan:5000,registry.home.arpa`. Each must use HTTPS and allow reading without a login. A mistake here stops all checks. |
| `IMAGE_UPDATE_REFRESH_INTERVAL_MS` | `43200000` | Time between two checks, in milliseconds. The default is 12 hours. |

## Special cases

| Variable | Default | Description |
|----------|---------|-------------|
| `MASTER_KEY_FILE` | - | Path to a file with the master key, instead of `MASTER_KEY`. The path is inside the containers, so mount the folder with the file into both `web` and `worker`. |
| `WORKER_DOCKER_ENABLED` | `true` | `false` stops collecting Docker stats. |
| `WORKER_LOCALHOST_AGENT` | - | Name that the app uses instead of `localhost` in the address of an agent. You don't need it if you enter the host's network address. |
| `POSTGRES_SSL` | `false` | `true` encrypts the connection to the database. |
| `POSTGRES_SSL_REJECT_UNAUTHORIZED` | `true` | `false` accepts any certificate from the database, so someone on the network could pretend to be it. |
| `POSTGRES_POOL_SIZE` | `10` | How many connections to the database `web` and `worker` may each open, at least 2 |

If you add a variable that isn't on this page, also add it under `environment:` of the right service in `docker-compose.yml`. Docker Compose passes on only what is listed there.

## Agent environment

These settings are for the agent on a Docker host. The **Add Docker host** dialog writes the files with the right values, so you rarely need this table.

<!-- Generated from agent/src/env.ts. Change that file, then run: bun run env:example -->
| Variable | Default | Description |
|----------|---------|-------------|
| `AGENT_HOST_NAME` | - | **Required.** Must equal the host's name on the **Hosts** page, under **Docker hosts**. Tokens from the manager carry this name as the `aud` claim, so a token for one host is refused by another. The agent exits at startup if it is unset. Example: `my-docker-host` |
| `AGENT_TRUSTED_PUBKEY` | - | The manager's Ed25519 public key (JWK) that the agent checks requests against. The generated .env sets it. Set this or `AGENT_TRUSTED_PUBKEY_FILE`. Example: `{"kty":"OKP",...}` |
| `AGENT_TRUSTED_PUBKEY_FILE` | - | Path to a file that holds the public key. It wins when both are set. Example: `/run/secrets/agent-pubkey.json` |
| `AGENT_PORT` | `9090` | Port the agent listens on. |
| `DOCKER_HOST` | - | Docker endpoint the agent reads. Use the socket proxy from the generated compose file. The agent will not start without it. Example: `tcp://socket-proxy:2375` |
| `TLS_CERT_PATH` | - | Where the agent reads its certificate. The generated compose file sets it. Keep it as it is, because the agent writes the certificate there when Homelab Manager sets up TLS. Example: `/opt/homelab-manager/stacks/hlm-agent-tls/cert.pem` |
| `TLS_KEY_PATH` | - | Where the agent reads the certificate's key. Set both paths or neither: with only one, the agent stops at startup. Example: `/opt/homelab-manager/stacks/hlm-agent-tls/key.pem` |
| `AGENT_IMAGE` | - | The image the agent runs, so the app can show which version each host is on. The generated .env sets it. Example: `ghcr.io/jaredglaser/homelab-manager-agent:latest` |
| `AGENT_CONTAINER_NAME` | `hlm-agent` | The agent's own container name, used when it updates itself. Change it only if you renamed the container. |
| `STACKS_DIR` | `/opt/homelab-manager/stacks` | Where stack files live inside the agent container. To move them on the host, change `HLM_STACKS_DIR` in the generated .env instead. |
<!-- End of the generated table -->
