# Development Guide

## Prerequisites

- [Git](https://git-scm.com)
- [Bun](https://bun.sh) (package manager and runtime), in the version that [`.bun-version`](../.bun-version) names. Its installer needs `curl` and `unzip`
- [Node.js](https://nodejs.org) 22.12 or newer. We recommend installing it with [nvm](https://github.com/nvm-sh/nvm), see [Clone the Repository and Install Bun and Node.js](#clone-the-repository-and-install-bun-and-nodejs). `bun dev` starts the development server Vite, which runs on Node. Without Node, every page answers with a 500 error
- [Docker](https://docs.docker.com/get-docker/) and [Docker Compose](https://docs.docker.com/compose/install/) 2.24 or newer
- *(Optional)* A host running ZFS for pool monitoring (read over SSH, see [ZFS Monitoring](../self-hosting/README.md#zfs-monitoring) in the self-hosting guide)
- *(Optional)* A Proxmox VE cluster with an API token for monitoring (see [Proxmox VE Monitoring](../self-hosting/README.md#proxmox-ve-monitoring) in the self-hosting guide)

### Clone the Repository and Install Bun and Node.js

Run every command in this guide from the project root, unless the guide says otherwise. First clone the repository, then install Bun and nvm:

```bash
git clone https://github.com/jaredglaser/homelab-manager.git
cd homelab-manager
curl -fsSL https://bun.sh/install | bash -s "bun-v$(cat .bun-version)"
curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.42.0/install.sh | bash
```

The last command comes from the [nvm README](https://github.com/nvm-sh/nvm#install--update-script), which always shows the newest version. If you already have Node.js 22.12 or newer, you don't need nvm.

Open a new terminal, so that it finds `bun` and `nvm`. Go back to the project root and install the current long-term support (LTS) version of Node.js:

```bash
nvm install --lts
```

## Environment Setup

A `.env` file is required. To protect it from being lost during `git clean` or worktree operations, store the real file outside the repo at `~/.config/homelab-manager/.env` and link it into the project root:

```bash
mkdir -p ~/.config/homelab-manager
cp .env.example ~/.config/homelab-manager/.env
ln -s ~/.config/homelab-manager/.env .env
```

If you can't create a symbolic link, use a hard link (`ln` without `-s`). Then always edit `~/.config/homelab-manager/.env`, not the `.env` in the project root. Some editors, and `sed -i`, save a file by replacing it with a new one. That breaks a hard link, and `bun dev` keeps reading the old copy. After such an edit, link the file again with `ln -f ~/.config/homelab-manager/.env .env`, which replaces the `.env` in the project root.

The `dev:local:*` scripts also pass `--env-file ~/.config/homelab-manager/.env` to compose so interpolation works even if the repo-side link is missing. Host-side `bun dev` still reads `.env` from the project root, so keep the link in place.

Most values in the copied file can stay as they are. Continue with the [Full Development Setup](#full-development-setup), or with [Manual (No Docker)](#manual-no-docker) if you don't want to use Docker. Each one says which values to set.

## Full Development Setup

This sets up everything: Docker monitoring, stack management, secrets, and sample containers to monitor.

### Step 1: Configure `.env`

The values that you copied from [`.env.example`](../.env.example) already fit this setup, except `MASTER_KEY`, which is empty. The app encrypts stored secrets and keys with it. Create a key:

```bash
openssl rand -base64 32
```

Open `~/.config/homelab-manager/.env` and put the output between the quotes:

```env
MASTER_KEY="<output of the command>"
```

Leave `COMPOSE_PROFILES` as it is. It has no effect on the `dev:local:*` scripts, because they pass `--profile management --profile oidc` explicitly. To run without the local login server Pocket ID, see [Opting out](dev-oidc.md#opting-out).

### Step 2: Start the Dev Stack

```bash
bun run setup              # Installs homelab-manager and agent

# Terminal 1: Start all Docker services
bun run dev:local:up

# Terminal 2: When dev:local:up has ended, run the web app locally with HMR
bun dev
```

The last part of `dev:local:up` is the seeder, a script that creates test users in Pocket ID, the local login server. If the seeder fails, the whole command fails. Fix the problem it reports, then run only the seeder again with `bun run dev:local:seed`.

`dev:local:up` starts:
- **PostgreSQL**: database
- **Worker**: background stats collector (generates a dev Ed25519 keypair for `localhost` on first run via `HOMELAB_DEV_SEED=true`)
- **Socket proxy**: safe Docker API access
- **Agent**: sidecar that streams container stats and handles deploys (reads the public JWK from `data/dev-agent-pubkey.json`)
- **Pocket ID and its seeder**: a local login server (OIDC provider) with test users and one-time login links, described in [Local OIDC Development](dev-oidc.md). They turn login on in the app

The worker never connects to Docker directly. It gets the stats from the agent, and the agent reaches Docker through the socket proxy. You don't have to open a port for Docker.

To sign in:

1. Open the file `data/dev-oidc-logins.txt` (see [Output files](dev-oidc.md#output-files)), and open the `dev-admin` link from it in your browser.
2. Pocket ID offers to set up a passkey. Press **Skip for now** and confirm.
3. Open http://localhost:3000 and press **Sign in**.
4. Allow Pocket ID to share your data with the app.

Each link works only once. To get new links, run `bun run dev:local:seed`.

### Step 3: Add Sample Containers via the Stacks Repo

The stacks feature uses an in-app git repo to store Docker Compose files. In this step you clone it and add some sample containers, so the dashboard has data to display.

You need a Git token to clone the stacks repo. Sign in to the app as `dev-admin`, open **Settings**, find **Auth Management** and press **Generate Token**. Enter any label, press **Generate** and copy the token, because the app shows it only once.

Then clone the repo with the following commands. When Git asks for a username, enter anything. When it asks for a password, paste the token. Don't put the token in the URL, because it would then be saved in your shell history and in `.git/config`.

```bash
git clone http://localhost:3000/api/git/stacks ~/stacks
cd ~/stacks
```

Stay in `~/stacks` and create a sample stack with lightweight containers:

```bash
mkdir samples
cat > samples/docker-compose.yml << 'EOF'
services:
  caddy:
    image: caddy:2-alpine
    container_name: sample-caddy
    ports:
      - "8082:80"
    restart: unless-stopped

  redis:
    image: redis:7-alpine
    container_name: sample-redis
    restart: unless-stopped

  whoami:
    image: traefik/whoami
    container_name: sample-whoami
    ports:
      - "8083:80"
    restart: unless-stopped
EOF
```

Open `manifest.yaml` (see [Manifest Format](git-stacks-repo.md#manifest-format)) and add the stack under `stacks:`. A new repository holds `stacks: {}`, so remove the `{}`. Don't remove stacks that are already in the list. If you remove one, the app no longer manages it, but its containers keep running.

```yaml
stacks:
  samples:
    host: localhost
    autoDeploy: false
```

Then push:

```bash
git add -A
git commit -m "Add sample containers stack"
git push
```

The containers of the stack don't run yet: `autoDeploy` is `false`, so the deploy waits for your approval. To start them, point at **Stacks** in the top navigation and open `samples` from the menu. Then go to **Deploys** and press **Approve**. Before this first deploy, the **Stacks** page warns that the agent inventory looks wrong. That is normal, because the agent has no stacks yet.

If you don't want to deploy the stack from the app, don't press **Approve**. Start the containers directly instead:

```bash
docker compose -f ~/stacks/samples/docker-compose.yml up -d
```

### Step 4: Verify Everything Works

1. Open http://localhost:3000
2. The **Docker** page should show running containers with live CPU/memory stats. The row of a new container can have an amber background for up to a minute. It means that no recent stats have arrived yet, because the agent looks for new containers once a minute
3. The **Stacks** menu in the top navigation, between **Docker** and **ZFS**, should list the `samples` stack

If stats aren't flowing, go back to the project root and check the worker logs:

```bash
bun run dev:local:logs:worker
```

### Management Commands

```bash
bun run dev:local:up           # Start all services
bun run dev:local:seed         # Write new login links for the test users, without a restart
bun run dev:local:down         # Stop all services
bun run dev:local:restart      # Recreate containers (picks up .env changes)
bun run dev:local:rebuild      # Rebuild images (layer cache, pulls base image updates) and restart
bun run dev:local:rebuild:fresh # Rebuild + reset the node_modules volume (run after bun.lock changes)
bun run dev:local:wipe         # Stop and delete all volumes (fresh database)
bun run dev:local:logs         # Tail all service logs
bun run dev:local:logs:worker  # Worker logs only
bun run dev:local:logs:agent   # Agent logs only
bun run dev:local:logs:db      # Postgres logs only
bun run dev:local:logs:pocketid # Pocket ID logs only
```

If you started the sample containers without the app ([Step 3](#step-3-add-sample-containers-via-the-stacks-repo)), stop them with `docker compose -f ~/stacks/samples/docker-compose.yml down`.

### Rotating the Dev Agent Keypair

You don't need this for the first setup. It is only for the development setup. For a real installation, follow [Rotating a Host Keypair](../self-hosting/README.md#rotating-a-host-keypair) in the self-hosting guide.

To replace the keypair of the `localhost` host, open the **Hosts** page and find the host under **Docker hosts**. Press the key icon, then **Rotate keypair** and **Confirm rotation**. This changes the keypair only in the database. The agent still trusts the old key in `data/dev-agent-pubkey.json`, and the worker still uses the key it loaded at startup. Stats, container lists, logs and deploys fail with a 401 error until you write the new key to the file and restart both:

```bash
rm -f data/dev-agent-pubkey.json   # the worker created it as root, so on Linux you can delete it but not write to it
docker exec homelab-db-local psql -U homelab -d homelab -t -A -c "SELECT public_jwk::text FROM agent_keypairs WHERE host_name = 'localhost'" > data/dev-agent-pubkey.json
docker restart hlm-agent homelab-worker-local
```

These commands use the default values: host name `localhost` (`DEV_HOST_NAME`), key file `data/dev-agent-pubkey.json` (`DEV_AGENT_PUBKEY_FILE`), and `homelab` as Postgres user and database. If you changed one of them in `.env`, change the commands too. Two of them must also match [`docker-compose.local.yml`](../docker-compose.local.yml):

- `DEV_HOST_NAME` must equal the agent's `AGENT_HOST_NAME`.
- If you moved the key file, change the agent's `AGENT_TRUSTED_PUBKEY_FILE` and the volume that holds the file.

### Image Update Checks

You don't need this for the first setup. A stack is a Docker Compose file that the app manages. The app checks whether newer images exist for your stacks.

#### Extra registries for image update checks

The app only asks these registries: docker.io, ghcr.io, quay.io, gcr.io, registry.k8s.io and lscr.io. To check images from another registry, add its hostname to `IMAGE_UPDATE_EXTRA_REGISTRIES` in `.env`. Separate several hostnames with commas. A port is optional:

```env
IMAGE_UPDATE_EXTRA_REGISTRIES="nas.lan:5000,registry.home.arpa"
```

Each registry must answer over HTTPS. If an entry is not a valid hostname, the app still starts, but no image update check runs. Every check shows the error until you fix the variable.

#### Scheduled image update refresher

The server checks every stack image on a schedule and stores the results in the `image_update_checks` table. The stacks panel reads the stored results, so it doesn't have to wait for a registry.

- `IMAGE_UPDATE_REFRESH_INTERVAL_MS` in `.env` sets the time between checks in milliseconds. The default is `43200000` (12 hours).
- A server restart does not reset the schedule. The next check runs one interval after the newest stored result. If a stored result is older than the interval, the server checks once at startup.
- If the scheduled checks can't start, the server keeps trying, with a longer wait each time.
- If the value is not valid, the scheduled checks don't run. The stacks panel still works and uses the default interval.
- If a check fails, the last good result stays and the error is stored next to it.

---

## Git Stacks Repository

Stack compose files are stored in an in-app bare git repo served at `http://localhost:3000/api/git/stacks`. See [docs/git-stacks-repo.md](git-stacks-repo.md) for full details on the repo format, manifest schema, and how pushes trigger deploys.

---

## Alternative Setup Options

### Manual (No Docker)

This runs the web app and the worker without Docker. You need your own PostgreSQL 16 server with the [TimescaleDB](https://github.com/timescale/timescaledb) extension. Do the [Environment Setup](#environment-setup) first. Then set these values in `.env`:

- `POSTGRES_HOST`, `POSTGRES_PORT`, `POSTGRES_DB`, `POSTGRES_USER` and `POSTGRES_PASSWORD`: the address and login of your database. The database must exist, and the user must be allowed to create the extension in it.
- `MASTER_KEY`: a new key, see [Step 1](#step-1-configure-env).

```bash
bun run setup           # Installs homelab-manager and agent

# Terminal 1: Start the worker first. It also creates the database tables
bun worker

# Terminal 2: Run the web app on port 3000
bun dev
```

Login is off, because `.env.example` sets `AUTH_DISABLED="true"`. No agent runs in this setup, so the Docker page stays empty until you add a host with an agent on the **Hosts** page.

---

## Testing

Tests use [Bun's built-in test runner](https://bun.sh/docs/cli/test), organized in `__tests__/` folders alongside source code.

```bash
# homelab-manager only
bun test --isolate          # Run homelab-manager tests (no coverage enforcement)
bun test --isolate --watch  # Watch mode (no coverage enforcement)
bun run test                # Tests + coverage enforcement
bun run test:coverage       # Coverage report only (no enforcement)

# Agent only
bun run test:agent          # Run agent tests
bun run test:coverage:agent # Agent tests with coverage thresholds

# Combined
bun run test:all            # Run both packages' tests in parallel shards
bun run test:coverage:all   # Run tests in both with coverage thresholds
```

`bun test --isolate` executes test files one at a time, so `bun run test:all` shards the
suite across concurrent `bun test --isolate` child processes instead ([`scripts/test-parallel.ts`](../scripts/test-parallel.ts)).
Files are discovered with `git ls-files --cached --others --exclude-standard` filtered through
bun's test-name patterns, so untracked new test files are included and gitignored trees are not.
Pass substring filters (`bun run test:all -- src/lib`) to shrink the set, or `--shards=N` to
override the shard count (defaults to CPU count, capped at 12). Failing shards print the tail of
their output. Full per-shard logs land in `.tmp/test-parallel/`. `bun run test` and
`bun run test:coverage` use Bun's own `--parallel` workers instead, which report one merged
coverage table for the gate to read.

### Coverage Requirements

- Function and line minimums live in the `THRESHOLDS` object in [`scripts/check-coverage.js`](../scripts/check-coverage.js). That file is the single source of truth for both packages (homelab-manager and agent both pipe into it), so check the values there instead of relying on a number copied into docs.
- Enforced by `bun run test` (which pipes `--coverage` to [`scripts/check-coverage.js`](../scripts/check-coverage.js)) and CI. Bare `bun test --isolate` does NOT enforce the thresholds.

Test files use `*.test.ts` naming in `__tests__/` directories co-located with source (e.g., [`src/lib/__tests__/stream-utils.test.ts`](../src/lib/__tests__/stream-utils.test.ts)).

### Shared Dependency Versions

The two packages (homelab-manager, agent) are independent Bun projects with their own lockfiles. They install separately so each Docker image build resolves exactly its own lockfile (the agent image is built from its own directory and pinned to its own lockfile). Dependencies in the shared set (`jose`, `zod`, `@types/bun`, `typescript`) are versioned once, in the root [`package.json`](../package.json):

- `bun run deps:check` fails when a package's shared dep differs from root or uses a caret/tilde range. CI runs this on every PR.
- `bun run deps:sync` copies root's versions into the other manifests and reinstalls the affected packages.
- Bump shared deps by editing root [`package.json`](../package.json), running `bun install` at the root, then `bun run deps:sync`.

### End-to-End (Playwright + MSW)

E2e tests cover what unit tests cannot. They run against static production builds
served over [MSW](https://mswjs.io) - the same in-browser mock backend that powers
demo mode - so there is no database or backend to stand up.

Unit tests run in Happy-DOM, so they cannot exercise real layout and overflow, the
service worker, WebSocket streaming end to end, canvas charts, the virtualizer's
real measurement, cross-tab broadcast, focus and scroll, or multi-step navigation
with live data. **A flow earns a Playwright test only when it needs one of those**;
anything else belongs in `bun test`, which is faster and easier to debug.

```bash
bun run test:e2e        # Build the demo + app targets, then run Playwright
bun run test:e2e:run    # Run against an already-built e2e-build/ (faster iteration)
bun run e2e:build       # Just build + stage both static targets under e2e-build/
bun run test:e2e:ui     # Playwright UI mode
```

Two targets share the handlers in [`src/lib/mock`](../src/lib/mock/): `demo` (the `VITE_DEMO_MODE`
build, smoke-tested) and `app` (the real non-demo build with `VITE_ENABLE_MSW`,
deep flows). Specs live in [`e2e/`](../e2e/); `*.demo.e2e.ts` run on `demo`, all other
`*.e2e.ts` on `app`, and `*.mobile.e2e.ts` run on the dedicated `mobile`
Playwright project in [`playwright.config.ts`](../playwright.config.ts) (viewport-sized smoke checks that pin the shell chrome). The
`.e2e.ts` suffix is deliberate: `bun test` collects
`*.spec.ts`, and Playwright's `test()` throws when bun's runner loads it. Tests
reshape individual responses per scenario with `overrideServerFn` (see
[`e2e/fixtures.ts`](../e2e/fixtures.ts)).

When authoring a spec, prefer role and text queries over test ids, adding
`data-testid` only where the DOM is genuinely ambiguous, and drive scenarios by
overriding the shared mocks rather than adding bespoke demo data, so the demo stays
representative of what the tests assert.

The flow inventory, including what is covered and what is still open, lives in
[issue #384](https://github.com/jaredglaser/homelab-manager/issues/384).

Playwright's browser must be available; in a fresh checkout run
`bunx playwright install chromium` first.

### End-to-End Auth (real server + Pocket ID)

The [MSW lane](#end-to-end-playwright--msw) cannot emit a real HttpOnly Set-Cookie, so the session cookie
contract (name, attributes, Max-Age against `SESSION_TTL_HOURS`, the single-name
read on https, logout deleting the server-side session row) is verified by a
separate lane that builds the real Nitro app and runs it against a real Pocket ID
and Postgres. Specs are named `*.authhttp.e2e.ts` and `*.authhttps.e2e.ts`, run
only via [`playwright.auth.config.ts`](../playwright.auth.config.ts), and are excluded from the MSW `app` project:

```bash
bun run test:e2e:auth        # Build realapp, seed Pocket ID, run the lane
bun run test:e2e:auth:run    # Specs only, against an already-built + seeded setup
```

Pocket ID and Postgres must already be reachable. The `e2e-auth` job in
[`.github/workflows/ci.yml`](../.github/workflows/ci.yml) shows the service containers and the env a local
run needs (`POCKET_ID_URL`, `POCKET_ID_API_KEY`, `POSTGRES_*`, `MASTER_KEY`).

The lane writes users and sessions, so the seed, the servers and the specs
refuse to run unless `POSTGRES_DB` is exactly `homelab_test`. Export it in the
shell: [`.env.example`](../.env.example) ships `POSTGRES_DB="homelab"`. Every Bun process in the
lane (seed, migrations, servers, TLS proxy) starts with `--no-env-file`, so a
`.env` file is never read and the Bun and Playwright processes see the same
shell values. The servers also force `AUTH_DISABLED=false`, drop `AUTH_ENABLED`,
and use the fixed `SESSION_TTL_HOURS` from [`e2e/auth/lane-config.ts`](../e2e/auth/lane-config.ts) (3, so a
hard-coded 8 hour default cannot pass). Any other variable exported in the shell
(`POSTGRES_SSL`, `MASTER_KEY_FILE`, ...) still reaches the servers. The specs
also read and edit the `sessions` table directly (expiry, role, logout deleting
the row). Servers are never reused between runs, because the seed rotates the
OIDC client secret on every run and a leftover server would hold the old one.

## Type Checking

```bash
bun run typecheck           # homelab-manager only
bun run typecheck:agent     # Agent only
bun run typecheck:all       # Both
```

## Production Build

```bash
bun run build           # Production build (runs typecheck first)
```

## TLS Setup (Agent Communication)

The manager provisions a per-host self-signed certificate automatically. It asks
for a single-use nonce (`GET /tls/challenge`), signs that nonce together with the
host name and the SAN list using the host key, and posts the signature to
`POST /tls/enroll`, where the agent verifies it against its trusted public key and
generates the keypair itself. The manager pins the returned public certificate as
the trust anchor for that host and rewrites the host's agent URL to https. The
handshake carries no bearer token, because for a host with no certificate it runs
over plain HTTP, where a token would be readable and replayable by any observer. The wizard-generated agent stack sets `TLS_CERT_PATH` and
`TLS_KEY_PATH` to the certificate files under the stacks mount, and the agent
serves HTTPS with them. Use Rotate TLS on the host's row on the Hosts page to
rotate a certificate.

Without a readable certificate the agent serves plain HTTP with a warning in its
logs, so the manager can reach it to enroll one. In that state the plain-HTTP
surface is restricted to `/health`, `/auth/verify`, `/tls/challenge` and
`/tls/enroll`, and every other endpoint is refused (`403` for an authenticated
request, `401` otherwise), because over plaintext the bearer-token auth is
defeated by any network observer. An agent with no readable certificate serves that surface
whether it is a first boot or a host whose certificates were removed, so the
manager can enroll a replacement. A half-configured pair, one of
`TLS_CERT_PATH`/`TLS_KEY_PATH` without the other, stops the agent at startup.

Agents with no `TLS_CERT_PATH`/`TLS_KEY_PATH` at all keep the full API over
plain HTTP, which is the intentional development setup (the dev compose does
not set the TLS paths), and the worker only talks to such agents when
`WORKER_ALLOW_INSECURE_AGENTS=true`, which [`docker-compose.local.yml`](../docker-compose.local.yml) sets.

If the manager loses its pinned certificate record, enrollment over the existing
https URL cannot succeed, because the manager cannot verify the agent it is
enrolling with. The recovery steps are in the Self-Hosting Guide:
[Agent TLS recovery](../self-hosting/README.md#agent-tls-recovery-the-manager-lost-its-pinned-certificate).

## Editor Setup (Zed)

MCP servers are the one piece Zed configures at the user level (`~/.config/zed/settings.json`) rather than per project. To match the repo's Playwright MCP setup (`.mcp.json`, used by Claude Code. Note that the file is gitignored and not committed, so it may not exist in a fresh clone), add:

```json
{
  "context_servers": {
    "playwright": {
      "command": "docker",
      "args": [
        "run",
        "-i",
        "--rm",
        "--init",
        "--network=host",
        "mcr.microsoft.com/playwright/mcp:latest",
        "--headless",
        "--browser",
        "chromium",
        "--no-sandbox",
        "--isolated"
      ]
    }
  }
}
```
