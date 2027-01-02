# Architecture

## System Overview

```mermaid
graph TD
    Browser["Browser<br/>(multiple tabs)"]

    subgraph TanStack_Start["TanStack Start Server"]
        Mux["WebSocket<br/>(/api/mux topics)"]
        PollSvc["StatsPollService<br/>(shared 1s poll)"]
        StackBroadcast["StackStatusBroadcastService<br/>(LISTEN docker_container_change + deploy_change)"]
    end

    subgraph Database["TimescaleDB"]
        DockerTable["docker_stats hypertable"]
        ZFSTable["zfs_stats hypertable"]
        ProxmoxTable["proxmox_stats hypertable"]
        ContainerEvents["docker_container_events hypertable"]
        DeployHistory["deploy_history"]
        ManagedHosts["managed_hosts"]
        EntityMetadata["entity_metadata"]
        StackSecrets["stack_secrets"]
        AgentKeypairs["agent_keypairs"]
        ZfsNodes["zfs_nodes"]
    end

    subgraph Worker["Background Worker"]
        Collectors["Collectors<br/>(AgentStats, ZfsNode, Proxmox, ContainerInventory)"]
    end

    subgraph Hosts["Managed Docker Hosts"]
        Agent1["Agent Sidecar<br/>(Docker)"]
        Agent2["Agent Sidecar<br/>(Docker)"]
    end

    subgraph ZfsHosts["ZFS Nodes"]
        Node1["hlm user + dispatcher<br/>(zpool_influxdb, zpool status)"]
    end

    ProxmoxHost["Proxmox VE<br/>REST API"]

    Browser <-->|"one WebSocket<br/>(topics)"| Mux
    Mux -->|"Subscribe"| PollSvc
    Mux -->|"Subscribe"| StackBroadcast
    PollSvc -->|"Query new rows<br/>(1 query/sec/source)"| DockerTable
    PollSvc -->|"Query new rows<br/>(1 query/sec/source)"| ZFSTable
    PollSvc -->|"Query new rows<br/>(1 query/sec/source)"| ProxmoxTable
    StackBroadcast -->|"LISTEN"| ContainerEvents
    Collectors -->|"INSERT"| DockerTable
    Collectors -->|"INSERT"| ZFSTable
    Collectors -->|"INSERT"| ProxmoxTable
    Collectors -->|"INSERT"| ContainerEvents
    Collectors -->|"SSE"| Agent1
    Collectors -->|"SSE"| Agent2
    Collectors -->|"SSH"| Node1
    Collectors --> ProxmoxHost
```

The frontend reads stats from the database, not directly from Docker/ZFS APIs. This enables:
- **Shared polling** - `StatsPollService` runs 1 query/sec per source, broadcasting results to every subscribed WebSocket topic
- **Direct DB queries** with seq-based cursors - no intermediate cache layer
- **Stale data detection** at both global (30+ second warning on the Docker and ZFS pages) and per-entity levels (amber highlighting for individual hosts/containers)
- **One line for the live connection**: `LiveConnectionNotice` in `AppShell` says on every page that the WebSocket has not worked for 10 seconds ([`src/lib/mux/live-state.ts`](../src/lib/mux/live-state.ts)). A page reports only a failure of its own topic, and the stale warning stays away until the connection has worked for 10 seconds

## Data Streaming Pipeline

The application uses a two-stage pipeline: background collection and real-time streaming.

### Stage 1: Background Collection (Worker)

```mermaid
flowchart LR
    Agent["Agent Sidecar<br/>(pre-computed metrics)"]
    SSE["SSE Stream<br/>(JSON events)"]
    WK["Worker Collector"]
    DB["TimescaleDB<br/>INSERT + NOTIFY"]

    Agent --> SSE --> WK --> DB
```

The worker connects to agent sidecars on each managed host via SSE. For Docker stats, the agent pre-computes metrics (CPU%, memory%, network/block I/O rates) before streaming, so the worker receives ready-to-insert rows. ZFS nodes are read over SSH (no agent, see [ZFS Nodes](#zfs-nodes-srclibzfs)). Proxmox is a direct REST API poll (no agent).

### Stage 2: Real-Time Streaming (Server -> Browser)

```mermaid
flowchart LR
    DB["TimescaleDB"]
    PollSvc["StatsPollService<br/>(1s shared poll)"]
    Mux["WebSocket<br/>(/api/mux topic adapters)"]
    Hook["useTimeSeriesStream<br/>(hook)"]
    Table["Virtualized Table<br/>(CSS Grid)"]

    PollSvc -->|"Poll every 1s"| DB
    DB -->|"New rows"| PollSvc -->|"Broadcast"| Mux -->|"topic frames"| Hook --> Table
```

### How It Works

1. **Agent sidecars** run alongside each managed Docker host, streaming stats and container events
2. **AgentStatsCollector** connects to each agent's `/stats/stream` endpoint and receives pre-computed Docker metrics (CPU%, memory, network/block I/O rates)
3. **ZfsNodeCollector** holds one SSH session per ZFS node, reads `zpool_influxdb` counters once a second and `zpool status -j` every 5 seconds, and turns the counters into rates
4. **ContainerInventoryCollector** connects to each agent's `/containers/events` endpoint and persists container inventory events to `docker_container_events`
5. **Proxmox collectors**, one per connection saved on the Hosts page, poll the Proxmox REST API at a configurable interval (1s or 10s), convert the cluster overview to flat rows, and insert into TimescaleDB
6. Stats are **inserted** into TimescaleDB wide hypertables
7. **StatsPollService** runs one `setInterval(1s)` per source (docker, zfs, proxmox), querying for new rows using seq-based cursors and broadcasting results to the WebSocket topic adapters behind `stats:*`
8. **One WebSocket at `/api/mux`** ([`server/routes/api/mux.ts`](../server/routes/api/mux.ts)) carries every live topic: `inventory`, `agent-inventory`, `settings`, `user-settings`, `stack-status`, `image-updates`, `proxmox-state`, `deploy-progress:<deployId>` (control class), `stats:docker|zfs|proxmox`, and `logs:<host>/<containerId>` (bulk class). Multiple browser tabs share the same connection and the same poll - only 1 DB query/sec per source
9. **Subscribe protocol** - the client sends `{ type: 'sub' | 'unsub', ref, topics }`; each command is answered by one `{ type: 'ack', ref, ok }` (with `error`/`code` on rejection), and topic data arrives as `{ type: 'event', topic, kind, payload }` with `kind` of `data`, `backlog_start`, `backlog_done`, `stream_end` (nothing more until the topic is subscribed again), `error`, or `dropped`. Re-subscribing a topic restarts its adapter and re-delivers initial state (snapshots or log backlog) - that is the resync mechanism; after every reconnect the client re-sends its full topic set. Bulk frames are shed under socket backpressure and reported as `dropped` counts, and a session holds at most 250 topics (circuit breaker)
10. The **`useTimeSeriesStream` hook** preloads history via REST, then merges topic updates into a time-windowed buffer with stale detection; shed frames surface as gap markers
11. **Virtualized tables** render via the shared `DataTable` component (CSS Grid + conditional `useVirtualizer`). Tables under 150 rows use `contentVisibility: 'auto'` so the browser natively skips layout/paint for off-screen rows while preserving Collapse animations on nested detail panels (which break under virtualization); larger tables enable contained virtualization. Per-entity stale indicators highlight hosts that stop reporting

## ZFS Nodes ([`src/lib/zfs/`](../src/lib/zfs/))

A ZFS node is its own kind of host, stored in `zfs_nodes` (address, port, user, the app's ed25519 private key encrypted with the master keyring, the pinned host key fingerprint, the fingerprint a node presented that is waiting for a confirm, state and last success). Server functions in [`src/data/zfs/functions.tsx`](../src/data/zfs/functions.tsx) add, confirm, verify and remove nodes. Adding and removing is admin only, a verify (the row's **Check** button) is admin or operator, and every role can list them. The private key never leaves the server.

**Node side** (`node-setup-script.ts`): the setup script creates the `hlm` user with the dispatcher as its shell, installs the dispatcher, and writes one `authorized_keys` line with `restrict,command="<dispatcher>"` (plus `from=` when the worker address is given). The dispatcher matches `SSH_ORIGINAL_COMMAND` as a whole string against `zpool_influxdb --no-histograms` and `zpool status -j --json-int`, execs the binary with fixed arguments, exits 127 when the binary is missing and 126 for anything else. The read ioctls need no capability, so the kernel itself refuses pool actions to `hlm`. `buildRemovalCommands` in the same file undoes the script, so a change to what the script installs changes both.

**Host keys:** the transport (`ssh-transport.ts`, ssh2) negotiates only the ed25519 host key, so its SHA256 fingerprint is the one the setup script prints. The add flow reads the key with a verifier that refuses it, so nothing runs before the user confirms it. `zfs_nodes.host_key_fingerprint` is pinned only to the fingerprint the node last presented. Every connect checks it, and a mismatch records `host_key_changed` with the presented fingerprint, reads nothing, and retries every 5 minutes. The transport offers ed25519 first and refuses any other key type. A node with no pin that offers none is `no_ed25519_key`, and a pinned node that offers none is `host_key_changed`, so the app never tells the user to regenerate the key of what may be an impostor. Confirm and Check notify the worker with the node's name, and its collector skips the rest of its wait. A failed Check shows its result on the node's row and leaves the node's state to the worker.

**Collection** ([`src/worker/collectors/zfs-node-collector.ts`](../src/worker/collectors/zfs-node-collector.ts), [`src/worker/zfs-node-manager.ts`](../src/worker/zfs-node-manager.ts)): one collector per node with a confirmed key, reconciled on `NOTIFY zfs_nodes_change` (sent on add, confirm, verify and remove, never on the worker's own state writes). A node whose key the worker cannot decrypt is marked `key_unreadable` and skipped, and removal waits at most 5 seconds for a collector, so neither blocks the other nodes. A session runs `zpool_influxdb --no-histograms` once a second and `zpool status -j` every fifth sample, as execs on one SSH connection, and never starts a command while its previous run is still open. The end of the channel marks a whole answer. A non-zero exit is `zpool_iter` stopping at a pool it could not read, so the pools printed before it are written and the rest get status-only rows, and a run that printed no pool, or that ended without an exit status (a signal), shows the `error` notice while status-only rows from the layout are still written each second. Each episode of failed runs logs once, and a run that exits 0 ends the episode. A read with no answer for 10 seconds shows the `timeout` notice and runs a liveness command every 10 seconds, which tells a node that is still up from a dead connection (`unreachable`). A hung `zpool status` keeps the last layout. A hung `zpool_influxdb` writes no rows until it finishes, and its channel stays open, since a process blocked on a suspended pool cannot be killed. A session therefore holds at most one blocked run of each command, well under sshd's 10 channels per connection, and leaves at most one stuck process of each command, two in all, per reconnect. Backoff resets only after a session stayed up a minute. After a key mismatch, a refused key or a missing ed25519 key, the next try waits at least 5 minutes, so the node's auth log is not flooded. A Confirm or Check wakes the collector, and a wake that arrives during an attempt makes its next backoff return at once. Each node runs on its own loop, so a suspended pool on one node never delays another. The layout from `zpool status` places devices under their vdevs and device groups (`@special`, `@dedup`, `@logs`, `@cache`, `@spares`), which `zpool_influxdb` does not label, and adds the cache and spare devices it does not report. Rates come from counter deltas over the node's own clock. A device's first sample in a session, and any sample whose counters went backwards (reboot, export and import), is blank. Byte counts and error counters stay exact as decimal strings into the bigint columns.

**Entities:** `zfs_stats.host` is the node name and `entity` is `pool/...` with `@group` segments, so two cluster nodes with a pool named `rpool` stay apart (`pve1/rpool`, `pve2/rpool` on the page). A node with no pools writes one `host` row per sample.

**States:** each row carries the `state` zpool printed (`ONLINE`, `DEGRADED`, ...), and [`device-state.ts`](../src/lib/zfs/device-state.ts) turns it into the chip and the banner of the ZFS page. It comes from `zpool_influxdb`. `zpool status` fills it for what that command leaves out: a suspended pool, a pool it did not print, and cache and spare devices. Spares report `AVAIL` or `INUSE`, which show no chip. The rollups have no state column.

## Proxmox Data Model

Proxmox uses a single wide `proxmox_stats` hypertable with an `entity_type` discriminator column to distinguish cluster, node, qemu, lxc, and storage entities (similar to how ZFS uses `entity_type` for pool/vdev/disk). This keeps the architecture consistent: one table -> one StatsPollService source -> one WebSocket topic -> one `useTimeSeriesStream` hook.

- **Bidirectional conversion**: `overviewToRows()` converts the Proxmox API overview to flat DB rows; `buildProxmoxOverview()` reconstructs the overview from latest rows per entity
- **Runtime-configurable interval**: The Proxmox poll interval (1s or 10s) can be changed via the settings UI; changes propagate via `SettingsListener` -> `ProxmoxCollector.pollInterval` setter
- **Entity ID convention**: nodes use `node` name, guests use `vmid`, storages use `${node}/${storage}` for cross-node uniqueness
- **Connections** (`proxmox_connections`, migration 055): saved on the Hosts page by admins, the token secret JWE-encrypted with the master keyring and re-encrypted by `migrate-secrets`. Stats rows carry the connection's address as `host`, so the address is unique per connection, a rename keeps the history together, and an address change starts a new series. The worker's `ProxmoxConnectionManager` ([`src/worker/proxmox-connection-manager.ts`](../src/worker/proxmox-connection-manager.ts)) runs one collector per connection and reconciles on `NOTIFY proxmox_connections_change`: a changed address, port, token or certificate setting restarts the collector, a rename or a re-encrypted secret does not, and a removed connection's in-flight request is aborted. The collector records its state in `proxmox_collector_state` under the connection id, and the `proxmox-state` topic lists every saved connection joined to that state, so a connection the worker has not reported on yet reads as collecting and no saved connection reads as not set up
- **Test connection** (`testProxmoxConnection`) runs from the web server and never writes the worker's state, so the Proxmox page and the Hosts page row keep showing what the worker sees

## Docker Stack Management

GitOps-style Docker stack management. Users define stacks as docker-compose files in a git repository managed by homelab-manager. Changes (via an in-app editor or `git push`) trigger deployments to Docker hosts through lightweight agent containers.

### High-Level Flow

```
User's IDE --git push--> homelab-manager git server --post-receive--+
                                                                     |
User's Browser --UI edit--> homelab-manager commits ----------------> Deploy Pipeline
                                                                     |
                                         +---------------------------+
                                         |                           |
                                    Agent (host-1)              Agent (host-2)
                                    via socket proxy            via socket proxy
```

### Components

| Component | Location | Description |
|-----------|----------|-------------|
| Agent container | `agent/` | Sidecar for Docker operations on managed hosts |
| Deploy pipeline | [`src/lib/deploy/`](../src/lib/deploy/) | Trigger-agnostic deploy orchestration |
| Git management | [`src/lib/git/`](../src/lib/git/) | In-app bare git repo with HTTP smart protocol |
| Crypto helpers | [`src/lib/crypto/`](../src/lib/crypto/) | Master key resolution, JWE encrypted-value, Ed25519 agent JWT signing |
| Stack service | [`src/lib/stacks/`](../src/lib/stacks/) | Stack CRUD, mapping, and status broadcast |
| Host management | [`src/data/hosts/`](../src/data/hosts/) | Host CRUD handlers with keypair enrollment and JWT signer resolution |
| Stacks UI | [`src/components/stacks/`](../src/components/stacks/) | Full stack management interface |
| Hosts UI | [`src/components/hosts/`](../src/components/hosts/), [`src/components/zfs-nodes/`](../src/components/zfs-nodes/), [`src/components/proxmox/ProxmoxConnectionsCard.tsx`](../src/components/proxmox/ProxmoxConnectionsCard.tsx) | The Hosts page: Docker hosts with the Add Docker host dialog, ZFS nodes, and Proxmox clusters |

### Managed Hosts & Agent Architecture

Hosts are registered on the Hosts page and stored in the `managed_hosts` database table with agent connection details and capabilities (docker).

**Collector creation** ([`src/worker/collector-factory.ts`](../src/worker/collector-factory.ts)):
- `resolveAgentUrl()`: rewrites localhost agent URLs to Docker-internal hostnames via `WORKER_LOCALHOST_AGENT` env var

**Managed-host collector lifecycle** ([`src/worker/host-collector-manager.ts`](../src/worker/host-collector-manager.ts)):
- `HostCollectorManager`: owns one `AsyncDisposableStack` per registered host, each containing `AgentStatsCollector` and `ContainerInventoryCollector` when the host has the Docker capability. `reconcile()` is the sole mutator: it adds collectors for new hosts, disposes them for removed hosts, and recreates them when a host's `agentUrl` or capabilities change. Reconcile calls are serialised through an internal promise chain so back-to-back notifications don't race.

**JWT signing**: Per-agent Ed25519 keypairs are stored encrypted in `agent_keypairs`. The deploy pipeline signs a short-lived JWT for each request; the agent verifies it against its trusted public JWK. Hosts with no keypair are skipped with a logged warning.

**URL remapping**: `resolveAgentUrl()` rewrites localhost agent URLs to Docker-internal hostnames via `WORKER_LOCALHOST_AGENT` env var, enabling the worker container to reach agents on the same Docker network.

### Agent Container (`agent/`)

A separate Bun package that runs as a sidecar container alongside each managed Docker host. Zero framework dependencies beyond Dockerode. It needs Docker (`DOCKER_HOST`) and exits at startup without it.

**Architecture:**
- Ed25519 JWT authentication (trusted public JWK loaded from `AGENT_TRUSTED_PUBKEY[_FILE]` at startup; per-request JWTs verified against it). JWTs carry `aud` set to the managed host name; the agent verifies it against the required `AGENT_HOST_NAME` so a token minted for another host is rejected
- Optional TLS via `TLS_CERT_PATH` and `TLS_KEY_PATH`, see [Agent TLS](#agent-tls)
- Connects to Docker via `DOCKER_HOST` env var (socket proxy recommended)
- A deploy or image update downloads first (`docker compose pull`, which follows each service's `pull_policy`) and then starts (`docker compose up`), so a failed download changes no container. Neither step has a time limit, and nor has a teardown. Restart, stop and start end after 5 minutes
- A download that gets no new data for 2 minutes is ended and started again, once, and again each time it got further ([`agent/src/lib/image-download.ts`](../agent/src/lib/image-download.ts)). A broken connection to the registry is tried again as long as each try gets further, and up to 10 times in a row when a try got data but no further. Docker can hide the layers of a repeated download, which it does for images with build attestations. The agent cannot see then whether data arrives, and nothing else that it may ask Docker shows it. It leaves such a download alone and ends it after an hour. The agent reads this from `docker compose --progress json`, which [`agent/src/lib/compose-progress.ts`](../agent/src/lib/compose-progress.ts) turns into one line for each image and container
- When a deploy is cut off while Docker replaces a container, the next `up` leaves the new container created but not started. The agent looks for such a container after each `up` and runs `up` once more
- A variable that the stack sets in its `.env` wins over the agent's own variable of that name, such as `HOSTNAME` or `HOME`. A variable without a value still gets the agent's. `COMPOSE_PROJECT_NAME` is always the stack's name ([`agent/src/lib/stack-process.ts`](../agent/src/lib/stack-process.ts))
- Every response, errors and SSE streams included, carries `X-Homelab-Agent: 1` (`AGENT_PROTOCOL_VERSION`, the wire protocol the agent speaks, which changes only on a breaking wire change and never carries the release version because unauthenticated responses send it too), set once in the central request handler ([`agent/src/lib/request-handler.ts`](../agent/src/lib/request-handler.ts)). The manager treats a failed response without it as an answer from something else, typically a reverse proxy's error page, and reports `agent_not_answering` instead of an agent failure. A proxy in front of an agent must pass the agent's response headers through, which is the default for nginx and Caddy. Agents older than 0.4.0 do not send it. A proxy's read timeout must be longer than 5 minutes, because the agent sends nothing while a restart, stop or start runs (nginx ends such a request after 60 seconds by default), and it must pass event streams on without holding them back

**Endpoints:**

| Method | Path | Purpose |
|--------|------|---------|
| GET | `/health` | Liveness heartbeat, status only (unauthenticated) |
| GET | `/info` | Agent version, the image reference and tag the agent runs, and Docker capability detail (authenticated) |
| GET | `/auth/verify` | JWT verification |
| GET | `/stats/stream` | SSE container stats with pre-computed metrics |
| GET | `/logs/:containerId` | SSE container log streaming: the last 200 lines, then live lines. The stream stays open when the container stops and follows its next run, until the container is removed |
| GET | `/containers/events` | SSE container inventory stream |
| POST | `/containers/:containerId/start` | Start a container |
| POST | `/containers/:containerId/stop` | Stop a container |
| POST | `/containers/:containerId/restart` | Restart a container |
| POST | `/stacks/deploy` | Run `docker compose up -d` |
| POST | `/stacks/update` | Pull images and recreate changed services |
| POST | `/stacks/teardown` | Run `docker compose down` |
| POST | `/stacks/restart` | Run `docker compose restart` |
| POST | `/stacks/start` | Run `docker compose up -d` |
| POST | `/stacks/stop` | Run `docker compose stop` |
| GET | `/stacks/status` | List stacks in working directory |
| GET | `/stacks/inventory` | List containerized stacks with image detail |
| GET | `/stacks/compose` | Fetch a stack's compose file content |
| WS | `/exec/:containerId` | Interactive shell into a container (WebSocket) |
| GET | `/tls/challenge` | Issue a single-use nonce for the enrollment handshake |
| POST | `/tls/enroll` | Enroll a TLS certificate for the agent, verified against a signed challenge (manager-driven) |
| POST | `/agent/update` | Spawn a helper container that replaces the agent with the digest-pinned target image |

**Streamed compose output:** the six compose POST routes (`deploy`, `update`, `teardown`, `restart`, `start`, `stop`) answer with JSON unless the request's `Accept` header lists `text/event-stream`. Then, once the request is validated and its files are written, the agent opens an SSE stream of named events: `start` (run id, action, stack), `phase` (`prepare`, `pull`, `up`, `down`, `restart`, `start` or `stop`, with its timeout for `restart`, `start` and `stop`), `line` (one output line from stdout or stderr, cut at 4096 characters), `progress` (only for `deploy` and `update`, see below), and a final `result` (status, exit code, timeout and failed phase, plus how many lines past the 8 MiB per-run cap, charged per serialized frame, were dropped and, only when some were, a `tail` of the newest dropped lines, at most 100 and 32 KiB serialized, so the end of the output is not lost). A `progress` frame holds the whole state and replaces the one before it: every image with its downloaded bytes and how long it has stood still, and every container with its state and since when. It is sent at most twice a second and never counts against the cap. It carries durations, not times, because the clocks of the host and of the server can differ. `start` says with `progress: true` that such frames follow. Each frame after `start` carries a `seq` that rises by one. The schemas are in [`agent/src/types/protocol.ts`](../agent/src/types/protocol.ts). The run is owned by an in-memory registry ([`agent/src/lib/compose-run.ts`](../agent/src/lib/compose-run.ts)), not by the request: a client that disconnects leaves compose running, and finished runs keep their result and last lines for 10 minutes (20 runs at most). Validation, size, path and file-write errors stay JSON with the same statuses as before.

**Socket proxy:** the agent reaches Docker through a proxy that lets only some requests through. The compose file from the **Add Docker host** dialog uses [linuxserver/socket-proxy](https://github.com/linuxserver/docker-socket-proxy) with the settings below. Another proxy works too if it allows the same requests.

| Setting | What the app needs it for |
|---|---|
| `CONTAINERS: 1` | Listing containers, and their state and stats |
| `POST: 1` | Every change, such as deploying a stack or downloading an image |
| `ALLOW_START: 1`, `ALLOW_STOP: 1`, `ALLOW_RESTARTS: 1` | Starting, stopping and restarting containers |
| `IMAGES: 1` | Downloading images and checking which version is on the host |
| `NETWORKS: 1`, `VOLUMES: 1` | Creating and removing the networks and volumes of a stack |
| `ALLOW_ARCHIVE: 1` | Deploying a stack with secrets or configs that don't come from a file |
| `ALLOW_LOGS: 1` | Showing container logs |
| `EXEC: 1` | The terminal |
| `EVENTS: 1` | Showing changes to containers as they happen |
| `VERSION: 1` | Checking that Docker answers, and which version it is |
| `INFO: 1` | Deploying a stack with an external network |
| `TIMEOUT_CLIENT: 0`, `TIMEOUT_SERVER: 0` | Keeping a terminal open while nobody types in it. By default the proxy closes it after 10 minutes |

### Agent TLS

Each agent gets its own self-signed certificate ([`agent/src/lib/tls-enroll.ts`](../agent/src/lib/tls-enroll.ts)). An admin starts the enrollment with **Verify connection** in the Add Docker host dialog, or with **Rotate TLS** on the host's row:

1. The manager asks the agent for a random value that works only once (`GET /tls/challenge`).
2. The manager signs that value, the host name, and the names and IP addresses for the certificate. It uses the private key that it holds for this host (see [Secrets and Keypairs](#secrets-and-keypairs)), and sends the signature to `POST /tls/enroll`.
3. The agent checks the signature with the public key it trusts. Then it creates the certificate and a new private key for it, which never leaves the agent. It sends back the certificate.
4. The agent restarts, because it chooses between HTTP and HTTPS only at startup.
5. When the agent answers over HTTPS with the new certificate, the manager stores that certificate and changes the agent URL to https. From then on it accepts only this certificate for the host.

As long as the agent has no certificate, such as the first time, the enrollment runs over plain HTTP, where others on the network can read the traffic. That is why its requests carry no token that someone could copy and use again. The manager also can't check who answers, so it trusts the certificate it receives. To make sure that it came from your agent, compare the fingerprint in the agent's log with the one that the key icon on the host's row shows.

At startup, `TLS_CERT_PATH` and `TLS_KEY_PATH` decide what the agent serves. The agent stack from the Add Docker host dialog sets both. A change to the files has no effect until the agent restarts.

- **Both set, certificate and key readable:** the agent serves HTTPS.
- **Both set, certificate or key missing or unreadable** (such as on the first start): the agent serves plain HTTP and logs a warning, so that the manager can enroll a certificate. It answers only `/health`, `/auth/verify`, `/tls/challenge` and `/tls/enroll`. Any other request gets `403` with a valid token and `401` without one.
- **Only one set:** the agent stops at startup.
- **Neither set:** the agent serves its full API over plain HTTP. This is meant for development. The worker uses such an agent only with `WORKER_ALLOW_INSECURE_AGENTS=true`, which [`docker-compose.local.yml`](../docker-compose.local.yml) sets.

If the manager loses the stored certificate, it refuses every https connection to that agent, also for a new enrollment. The agent must first go back to plain HTTP. See [Agent TLS recovery](../self-hosting/README.md#agent-tls-recovery-the-manager-lost-its-pinned-certificate).

### Agent Updates ([`agent/src/handover.ts`](../agent/src/handover.ts))

Agent updates are manager-driven and manual only: the manager resolves the registry digest of its own agent image, the Hosts page flags hosts whose agent source differs, and an admin applies the update per host.

**Mechanism:** a container cannot replace itself in-process (stopping it kills the process driving the recreate, and the replacement cannot bind the published port while the old container still runs). On `POST /agent/update` the agent spawns a one-shot helper container from its own current image through the Docker socket proxy; the helper outlives the agent container and performs the swap from outside.

**Update sequence (helper container, `bun src/handover.ts`):**
1. Pull the digest-pinned target image from the registry
2. Inspect the agent container to capture environment and host config
3. Stop and remove the old container
4. Create a new container with the same config but the new image
5. Start the new container
6. Poll the Docker healthcheck, then verify the agent's HTTP `/health` endpoint, rolling back to the previous digest on failure

**Detection:** CI stamps each agent image with a hash of its build inputs (`AGENT_SOURCE_HASH`, also the `AGENT_SOURCE_HASH_LABEL` image label), and the agent reports it and its running image digest on `/info`. The worker's inventory sweep reads the label from the registry image the manager points at and compares hashes, so a rebuild of unchanged source on every merge to `main` is not flagged. When either side has no hash (an older agent, a local build), it compares digests instead. A sweep whose label read fails keeps each host's stored verdict. It persists the verdict the Hosts page displays. The Update button applies the same comparison: when the agent's hash equals the label read for the target image, it reports the agent as up to date without calling `/agent/update`. When either hash is unknown, or the label read failed, the agent decides by digest.

**Confirmation:** `updateAgent` is a POST that claims the host row (`agent_update_state = 'running'`, migration 050) before it calls the agent, so a second request while one runs is refused without reaching the agent. The request returns `started` as soon as it holds the row, because the agent's own 202 can take over a second. The rest runs in the background: the pre-check, the call to the agent and the health polling that confirms the swap. Every outcome, including already current and a refusal, is written to the row, with the final write retried three times. A crash in the background run stores `errored`. Every change to those columns fires `agent_inventory_change`, so each open Hosts page gets it on the `agent-inventory` topic. `initServer()` runs when the process starts and marks an update that started before it as `interrupted`. The claim does not wait for it: a running row that started before the process, or more than 10 minutes ago (`AGENT_UPDATE_STALE_AFTER_MS`, past the longest update of about 3 minutes), can be claimed again, and the snapshot shows such a stale row as `errored`.

**Certificate enrollment:** `rotateHostTls` (Verify connection in the Add Docker host dialog, and Rotate TLS on a host row) follows the same pattern, because an enrollment can run for minutes. A reverse proxy ends a request that stays silent past its own limit, and the production server ends one with no body (any GET) after 10 seconds of silence (measured on Bun 1.4.4, which does not cut a POST that carries a body). It is a POST that claims the host row (`tls_enrollment_state = 'running'`, migration 056) and returns `started`. The enrollment runs in the background and writes its result to the row: the new https URL, or a failure code. The page reads it on the `agent-inventory` topic, so the row shows the run and its result in every tab, and only the tab that started it opens the plain HTTP question. A failure is shown once, in the row: its red line replaces the health text until the next Check, Update agent or Rotate TLS in that tab and gives way to a health failure that is newer than it. While the Add Docker host dialog is open for a host, the dialog shows its failure instead of the row. A toast appears only for a failure the row cannot show. A verified host whose agent only answers over plain HTTP ends with `plaintext_confirmation_required` and nothing changed, and the row's confirm dialog starts a second run with `acceptPlaintextEnrollment`. A host that was never verified needs no confirmation. A tab that loads after a run ended shows no line for it, with two exceptions that stay until the next run: a result waiting for the plain HTTP confirmation, and a verification that did not succeed on a host that was never verified. A run interrupted by a restart is marked `interrupted` by the same startup step, and a running row older than 15 minutes (`TLS_ENROLLMENT_STALE_AFTER_MS`, past the longest enrollment of about 7 minutes) can be claimed again and reads as `errored`. An agent update and an enrollment both restart the agent, so only one of them holds a host: the row disables each while the other runs, and each claim's `UPDATE` refuses while a live run of either kind holds the row and names the one in the way.

### Deploy Pipeline ([`src/lib/deploy/`](../src/lib/deploy/))

Trigger-agnostic orchestration layer. Accepts `DeployRequest` objects assembled inline by each caller: [`src/lib/git/post-receive-handler.ts`](../src/lib/git/post-receive-handler.ts) for git pushes, [`src/lib/stacks/stack-service.ts`](../src/lib/stacks/stack-service.ts) for UI actions (deploy/teardown/rollback). There is no separate trigger-builder layer.

**Pipeline stages:**

```
DeployRequest -> Validate -> Resolve Secrets -> Dispatch to Agent -> Record Result
```

- **Change detection:** Content hashing to skip no-op deploys. A push is compared with the newest deploy that ran (`getLatestRun`), and only when that one succeeded. After a deploy that failed, was cancelled or still runs, the host can have other files than the last successful one
- **Secret resolution:** Pluggable `SecretResolver` interface. Finds every variable of the compose file with `parseVariables` ([`src/lib/stacks/parse-variables.ts`](../src/lib/stacks/parse-variables.ts)): `$NAME`, `${NAME}` in all its forms, and names listed under `environment` without a value. Values are stored JWE-encrypted in the `stack_secrets` table
- **Concurrency control:** PostgreSQL partial unique index prevents concurrent deploys to the same stack+host. A blocked UI deploy gets an immediate failed response that names the blocking deploy (awaiting approval, or in progress and for how long). The pipeline also broadcasts the `in_progress` transition on the stack-status channel, so the stack editor disables its actions while a pending or in-progress row exists instead of letting the click fail server-side. Every action from the UI runs in the background: the request returns `in_progress` as soon as the row is marked, because a deploy can take any time and a request that stays open for minutes can be sent again by a proxy or browser. The result reaches clients through the stack-status channel (`triggerDeploy` is a POST server function for the same reason)
- **Waiting pushes:** every deploy of a git push goes through `deploy_queue`, which holds the newest push per stack+host. All of them are in the queue before git gets its answer, so they show as Queued and survive a restart. They also survive a power cut, because the connections of the web server wait until a write is on disk (`synchronous_commit=on`), which the worker does not do for its stats. They deploy one after the other on each host, and hosts at the same time, so a deploy that waits for a health check holds back the later stacks of that push. A push whose stack has an active deploy waits until that one ends. Taking a push out of the queue and recording its deploy is one SQL statement, so a crash cannot lose it in between. A waiting push that the user cancels leaves the queue and stays in the history as cancelled, also after a restart. It is dropped without an entry in the history when a newer push or a UI deploy replaces it, or when the stack was removed from management or moved to another host
- **Rollback:** `triggerStackDeploy` with a `commitSha` puts the compose file of that commit back as a new commit, then deploys the new commit. The deploy takes its row in `deploy_history` before the commit is written, so a rollback that is refused because of another deploy leaves no commit. When the commit can't be written, nothing is deployed and the row fails with the reason. When the deploy itself fails, the commit stays and **Deploy** tries the same version again. A push that lands while the rollback waits for the repository is older than its commit, so it is dropped from the queue. The new commit's ID goes into `commit_sha` and the version it puts back into `rollback_to`, which the row in the Deploys tab shows. A rollback to the version the repository already has makes no commit and only recreates the containers
- **The user's own `.env`:** a stack folder can hold an `.env` file that the app did not write. With every deploy and image update the server sends `envFileCheck`: the SHA-256 of every `.env` it has sent for that stack and host (`deploy_history.env_hash`), and whether any variable has a value. A file whose hash is not among them is the user's. With no values the agent leaves it, and Compose reads it. With values the agent refuses before it changes a file or a container. An agent from before this check ignores the field and overwrites or deletes the file
- **No image builds:** `checkImageBuild` ([`agent/src/routes/stacks.ts`](../agent/src/routes/stacks.ts)) runs before every deploy, image update and start. It refuses a stack when a service with `build:` has no image on the host and none that can be downloaded, or sets `pull_policy: build`. Its downloads follow the same rules as those of a deploy, and before a start they count against its time limit of 5 minutes. Every `docker compose up` also gets `--no-build`. A build started through the socket proxy fails halfway and leaves a privileged BuildKit container on the host
- **Host check:** before each deploy, image update and teardown, whatever started it, and before each Stack Drift action, the server asks the agent's `/health` for up to 5 seconds, again and again while the connection fails. With no answer at all nothing else is sent to the host, and the deploy or the drift action fails with a message that says so. Any answer counts, also from an unhealthy agent. The host's stored status is not used
- **No time limit:** nothing in the app ends a deploy, an image update or a teardown because it takes long. The agent ends only a download that stands still, or that Docker shows no progress of for an hour (see [Agent Container](#agent-container-agent)). `followComposeRun` ([`src/lib/clients/agent-compose-stream.ts`](../src/lib/clients/agent-compose-stream.ts)) follows the run over the agent's event stream and gives up only when nothing arrives for 60 seconds, not even a heartbeat. An agent older than 0.4.0 answers with JSON at the end, and for it the limits of 5 minutes (16 for an image update) stay
- **Live progress:** the pipeline hands every event of the agent's stream to `liveDeploys` ([`src/lib/deploy/live-deploys.ts`](../src/lib/deploy/live-deploys.ts)), which keeps one entry per running deploy in memory and sends the whole state to the `deploy-progress:<deployId>` topic at most twice a second. A page that is opened in the middle therefore shows where the deploy is now. An agent without `progress` frames gets the newest output line of each layer, image and container shown instead, and the page asks to update it. The entry ends with the deploy, and the saved output takes its place
- **Cancel:** the agent reports in `cancel` frames whether its run can be stopped now, and if not, why: it can while it downloads, and while Compose only waits for a health check. It can't while containers are started or replaced, or while Compose waits for a container that has to finish, such as a migration, because the next service would then start beside it. For the same reason it can't while a replaced service has such a container still ahead of it. The pipeline keeps that state and the run ID in `runningDeploys` ([`src/lib/deploy/running-deploys.ts`](../src/lib/deploy/running-deploys.ts), in memory), and the deploy history carries it to the page as `cancelState`. `cancelDeploy` ([`src/lib/deploy/cancel-deploy.ts`](../src/lib/deploy/cancel-deploy.ts)) sends `POST /stacks/cancel` to the agent, or removes a waiting push from `deploy_queue`. Compose removes every container it replaces before it starts the first new one, and stops those with `restart: true` in `depends_on`, so after a cancelled wait the agent starts those that ran before. An agent that sends no `cancel` frames gets no Cancel button
- **Interrupted deploys:** when the web server starts, it goes through three steps and tries each again until the database answers. First it queues the deploys of a git push that was cut off before its answer. Then `startup-recovery.ts` fails the deploys that the last process left `in_progress`, and those still `pending` that did not come from a git push. Last, `waiting-deploys.ts` deploys every push that still waits, once its host answers. A push that waits for approval keeps waiting for it. A push behind a deploy that the restart cut off stays queued until the next deploy of that stack (`deploy_queue.host_may_be_busy`), because the host can still be running the cut-off one. A result that the database does not take is written again until it does, so a deploy does not stay in progress while the server runs
- **Agent client:** HTTP wrapper for communicating with agents (deploy/teardown/restart)
- **Bounded logs:** `boundComposeLogs` (`bounded-log-buffer.ts`) runs on every compose output the manager records. Each line loses ANSI CSI/OSC sequences, control characters other than tab and bidi overrides, and is cut at 4096 characters. The run is then bounded to 256 KiB, marker included: whole lines for the first 32 KiB, an `[... N lines (X KiB) omitted ...]` marker, then the last lines that fit, so the tail uses any space the head left over. A run within 256 KiB is never cut, only sanitized. `deploy_history.logs` and `DeployResult.logs` carry the same string. Control and drift-teardown error text goes through the same function at 16 KiB (2 KiB head). Line breaks (`\r\n`, `\r`) are normalized to `\n`. The stack-status broadcast message and the 2000-character server log tail still read the agent's raw output. `failedDeployReason` (`src/lib/stacks/deploy-outcome-toast.ts`) turns that output into the one line that says why a deploy failed

**Database tables:**
- `managed_hosts`: registered Docker hosts with agent connection details and capabilities
- `deploy_history`: deploy records with status tracking (pending -> in_progress -> succeeded/failed/no_change/cancelled). A waiting git push is recorded as `queued`, which the active-deploy partial unique index excludes so the marker can coexist with the deploy it waits on
- `deploy_queue`: newest git push that waits to deploy, one row per stack+host
- `docker_container_events`: per-host container inventory events from agent `/containers/events`

### Stack Status Pipeline

Real-time stack container status tracking from agent to browser:

```mermaid
flowchart LR
    DE["Docker Events"]
    AE["Agent /containers/events"]
    CIC["ContainerInventoryCollector"]
    DB["docker_container_events table<br/>+ NOTIFY docker_container_change"]
    BS["StackStatusBroadcastService<br/>(LISTEN docker_container_change + deploy_change)"]
    Mux["stack-status topic<br/>(/api/mux)"]
    UI["useStackStatus hook"]

    DE --> AE --> CIC --> DB --> BS --> Mux --> UI
```

- **Agent** subscribes to Docker daemon events, streams container inventory via SSE
- **ContainerInventoryCollector** (worker) persists events to the `docker_container_events` table
- **StackStatusBroadcastService** (server) listens to PostgreSQL `NOTIFY` on `docker_container_change` and `deploy_change` channels
- **Topic adapter** sends the full `StackStatusEntry[]` snapshot on every subscribe (and re-subscribe), then incremental updates over the `/api/mux` WebSocket
- **Payloads:** a `StackStatusEntry[]` array (snapshot, and per-stack entries on container changes) and `{ type: 'deploy_changed', stack, host, outcome? }`

### Git Management ([`src/lib/git/`](../src/lib/git/))

Server-side git repository using isomorphic-git for repo operations and git CLI for HTTP smart protocol.

**One place opens the repository** (`stacks-repository.ts`):

The `stacks_repository` table holds the ID of the stacks repository, and the folder holds the same ID in `homelab-manager-id`. Every read calls `openStacksRepository()` and every write runs in `changeStacksRepository()`, which checks again inside the repository lock.

```text
No ID recorded  -> take the repository in the folder, or create an empty one
                -> write the ID file if there is none, then record the ID
IDs match       -> go on
Anything else   -> refuse with stacks_repository_missing, create nothing
```

**Git HTTP smart protocol** ([`src/routes/api/git.$.ts`](../src/routes/api/git.$.ts)):

Exposes a standard git HTTP endpoint at `/api/git/stacks/...` for clone, fetch, and push operations.

```
Clone/Fetch:
  GET  /api/git/stacks/info/refs?service=git-upload-pack
  POST /api/git/stacks/git-upload-pack

Push:
  GET  /api/git/stacks/info/refs?service=git-receive-pack
  POST /api/git/stacks/git-receive-pack
```

- Bearer or Basic token authentication (the token is the Basic password field)
- Repo name validation and path traversal protection
- Request body size limit (50MB)
- Subprocess exit code checking

**Push flow** (`receivePush` in `stacks-repository.ts`, under the repository lock):

```mermaid
flowchart TD
    A[Store the current commit as push_base] --> B[git receive-pack]
    B --> C{New commit?}
    C -->|No| D[Clear push_base and answer git]
    C -->|Yes| E[diffCommits - compare tree snapshots]
    E --> F[identifyChangedStacks - extract top-level dirs]
    F --> G{Any stack dirs changed?}
    G -->|No| D
    G -->|Yes| I[Read manifest.yaml from newHead]
    I --> J[Validate manifest]
    J --> K{Stack in manifest?}
    K -->|No| L[Log: not in manifest - skip]
    K -->|Yes| M[Queue the deploy in deploy_queue]
    M --> D
    D --> N[Start the queued deploys in the background]
```

If the database does not answer before git changes the repository, the push fails and nothing is saved. If it goes away after that, git still reports success, because the commit is saved. `push_base` then stays set, and the server queues the changed stacks when the database answers again, at its next start, or before the next change of the repository, whichever comes first.

**Manifest format** (`manifest.yaml`):

```yaml
stacks:
  plex:
    host: homeserver
    autoDeploy: true
  traefik:
    host: homeserver
    autoDeploy: false
```

**In-app editor operations** ([`src/lib/git/editor-operations.ts`](../src/lib/git/editor-operations.ts)):

- `saveAndCommitFile`: save a compose file and create a commit
- `updateManifest`: add/update a stack entry in manifest.yaml

**Concurrency safety:** Commits are serialized per-repo via an async mutex to prevent lost updates from concurrent writes.

**Key modules:**

| Module | Purpose |
|--------|---------|
| `repo.ts` | Bare repo init, commit, read, list, log, diff (isomorphic-git) |
| `git-server.ts` | HTTP smart protocol handlers via `child_process.spawn` (Node-compatible for Vite SSR dev) |
| `git-http.ts` | Path parsing and request type classification |
| `manifest.ts` | YAML manifest parsing and validation |
| `post-receive.ts` | Change detection and deploy request builder |
| `post-receive-handler.ts` | Queues a deploy for every stack a push changed |
| `stacks-repository.ts` | Checks, creates and adopts the stacks repository, and guards every write |
| `editor-operations.ts` | In-app file save/commit and manifest updates |
| `git-server-functions.ts` | File tree builder for UI |

### Secrets and Keypairs

At-rest encryption uses a versioned keyring of symmetric keys (base64, 256-bit) resolved at startup: `MASTER_KEY`/`MASTER_KEY_FILE` maps to KID `v1`, and `MASTER_KEY_<KID>` variants enroll additional keys for rotation (see the self-hosting guide's Master Key Rotation section).

- **Stack secrets** (`stack_secrets` table): name/value pairs stored as JWE-encrypted blobs. The deploy pipeline writes the values of the variables a compose file names into the `.env` content it sends to the agent, quoted by the dotenv rules of Compose ([`src/lib/crypto/encrypted-value.ts`](../src/lib/crypto/encrypted-value.ts))
- **Agent keypairs** (`agent_keypairs` table): per-host Ed25519 keypairs. The private JWK is stored JWE-encrypted. The public JWK is written to the wizard-generated .env at the Compose file step (the compose references it as `${AGENT_TRUSTED_PUBKEY}`), so the deployed agent trusts the manager from first boot ([`src/data/hosts/handlers.ts`](../src/data/hosts/handlers.ts)). The dev compose flow writes the JWK to `data/dev-agent-pubkey.json` and the agent loads it via `AGENT_TRUSTED_PUBKEY_FILE`. Each deploy request carries a short-lived JWT signed by the private key ([`src/lib/crypto/agent-jwt.ts`](../src/lib/crypto/agent-jwt.ts))
- **ZFS node keys** (`zfs_nodes.private_key_jwe`): one OpenSSH ed25519 private key per node, JWE-encrypted. `bun run migrate-secrets` re-encrypts them with the other encrypted columns. The worker compares the decrypted key, not the ciphertext, so a rotation keeps running sessions
- [`src/lib/crypto/master-key.ts`](../src/lib/crypto/master-key.ts) handles key resolution and exports the AES-GCM key object used by the JWE helpers

### Stacks UI

Full stack management interface at `/stacks` (top-level navigation).

| Component | Purpose |
|-----------|---------|
| `StackActionBar` | Deploy, teardown, restart action buttons |
| `ComposeEditor` | Monaco YAML editor with Compose schema validation |
| `DeployHistoryList` / `DeployHistoryRow` | Deploy history timeline with rollback |
| `VariablesPanel` / `VariableRow` | Stack variables editor (JWE-encrypted in `stack_secrets`) |
| `CreateStackDialog` | Create new stack |
| `DeleteStackDialog` | Stack deletion confirmation |
| `RollbackDialog` | Asks before a rollback, and says what it does |
| `StackSettingsDialog` | Stack settings editor |
| `ImageUpdateDialog` | Registry update check and release notes per container image |

**Real-time updates:** The `useStackStatus` hook subscribes to the `stack-status` topic on the `/api/mux` WebSocket. Container status changes and deployment completions are broadcast to all connected browsers. A page that was disconnected misses those messages, and so does every page while the server has no database connection. So the server sends `deploys_missed` when a page subscribes and after each (re)LISTEN, and the page then reads the deploys and the stack list again. `image-updates` does the same with `updates_missed`. The other topics send their current state instead.

### Image Update Checks ([`src/lib/image-updates/`](../src/lib/image-updates/))

On-demand registry checks behind two GET server functions (`getImageUpdateInfo`, `getImageChangelog`). The stack containers panel calls `getImageUpdateInfo` on mount. Each distinct image the stack runs is checked against its registry's tag list, and the running tag doubles as the constraint: `redis:7` matches newer 7.x only, `redis:7.4` newer 7.4.x, variant suffixes (`7-alpine`) must match exactly, and prereleases never count as updates unless the running tag is one. Floating tags (`latest`) are digest-compared instead: the agent resolves each container's `RepoDigests` at event time (cached per image ID and name in the broadcaster) and the inventory pipeline persists it as `docker_container_events.image_digest` (migration 039, also carried in the NOTIFY payload), so an update is a moved manifest digest on the registry side. Without a stored digest the check of a floating tag stays inconclusive. An image that did not come from a registry is not looked up under any tag: the agent sends `NOT_FROM_REGISTRY` instead of a digest. Update images leaves it out of the pull and says so in the deploy log. What counts is the name that the container or the compose file uses, because a pull of that name is what would replace the image. An image built as `redis:7` stays left alone after a push as `backup/redis`. Docker's `Identity` says so for an image that was built and never pulled or pushed under that repository. Docker's older image store sends no `Identity`, and there it is an image without a repo digest for that repository. That store also keeps no record of a build, so a pulled image that was only given its name with `docker tag` counts too, until it is pulled under that name. The containerd store of Docker 29.1 and older sends none either, but its images carry a `Descriptor`: their origin is unknown and they are checked like any other. The containerd store of 27.5 sends no `Descriptor`, so there a container that still runs an old version of a pulled image counts as not from a registry until it is created again. A push under the used name counts as coming from a registry, and the agent reads such images again on every pull or push event. The running version used for the comparison is the image's declared `org.opencontainers.image.version` when it agrees with the version axes the tag pins; otherwise the check guesses from the tag name and records that (`versionSource`). The dialog then shows a Version-unknown badge, unless the tag is a full version such as `1.10.1`. It shows the badge for a floating tag or a digest pin too when the image declares no version. Registries: Docker Hub via its Hub API, everything else through the anonymous Docker Registry v2 token flow with the token realm pinned to the registry's own host. Release notes are cached in memory for 1 hour. Failures are not cached.

The scheduled refresher ([`src/lib/image-updates/update-refresher.ts`](../src/lib/image-updates/update-refresher.ts)) re-checks every stack image every `IMAGE_UPDATE_REFRESH_INTERVAL_MS` (default 12h, wall-clock anchored to the newest row's `checked_at`) and persists results in `image_update_checks` (migration 042, rekeyed per stack by migration 043): one row per (host, stack, image) with the summary fields, a `checked_at` stamp, and the registry manifest `etag` plus the `manifest_digest` it was returned for, so floating-tag checks can send a conditional request and get a 304 when nothing moved - and the 304 is only honored while the stored digest still matches what the containers run. A tag like `1.27-alpine` whose image does not declare its version is also compared by digest before an update is shown, because the tag alone reads as 1.27.0. `latest_overall_tag` holds the newest version that counts like the running tag (`newestVersionLike` in [`version.ts`](../src/lib/image-updates/version.ts)). On Docker Hub, whose tag list holds digests, it is not above the version behind `latest`, unless the running tag is above it or is a pre-release. The stack page names it when the tag does not move to it. An image or tag the registry does not know counts as a failed check. Docker Hub sends the newest tags first, so its first 1000 are enough. ghcr.io and lscr.io send the oldest first, so up to 60 pages are read. When a list is longer or breaks off, no newer version is named and the digest of the running tag decides whether there is an update. The check that Update images waits for reads at most 10 pages and keeps the stored versions when that is not enough, as does a full check that breaks off. Without a stored newer version the dialog says that newer versions could not be checked. An image that the registry answers with 404 does not stop Update images, because a private image gets the same answer. An image that did not come from a registry keeps no row. A failed check updates only the error columns and keeps the last known good tags. State changes versus the stored row are published by `imageUpdateBroadcastService` through `NOTIFY image_update_change` onto the `image-updates` mux topic, where the client refetches the panel query. `getImageUpdateSummaries` serves panel reads from the persisted rows and falls back to a live check (writing through) only when rows are missing or older than twice the interval.

Release notes come from GitHub Releases, resolved from the image's `org.opencontainers.image.source` label, and are fetched only when the dialog opens to stay inside GitHub's anonymous rate limit. A container label `homelab-manager.release-repo` overrides that resolution for images whose source label points at a wrapper repo (e.g. `caddyserver/caddy-docker` publishes no GitHub releases; the project's releases live at `caddyserver/caddy`). Its value is always a full repository URL and the host decides the provider, so adding a second forge later means adding its host and API grammar, not a new label syntax; only `github.com` is supported today, and other hosts get an error saying so. Empty and failed changelogs carry fix-it copy (add the label, fix its value) instead of a bare "no releases", and empty results are not cached so a label fix takes effect on the next dialog open. The dialog defaults to releases matching the running tag's constraint with an all-releases toggle, so an out-of-constraint major (3.0 while running `:2`) stays discoverable without being offered as the update. Releases render as collapsible rows (tag and date in the trigger, notes collapsed) with the newest expanded, so a long changelog does not take over the dialog.

### Host Management (Hosts page)

Docker hosts are set up in the Docker hosts section of the Hosts page ([`src/components/hosts/`](../src/components/hosts/)). Its rows come from the live agent inventory (`useAgentInventory`), so a host shows as soon as it is created:

| Component | Purpose |
|-----------|---------|
| `AddHostWizard` | The steps inside the Add Docker host dialog: keypair generation, agent stack and .env generation, and TLS provisioning. Closing it keeps the half-set-up host, and Finish setup on its row reopens it. A verification keeps running when the dialog is closed, and the host's row shows its result |
| `DockerHostsCard` | Host list with status, agent version, and actions |
| `HostDialogs` | Edit and delete confirmation dialogs, and the question Rotate TLS asks before it enrolls over plain HTTP |
| `DockerHostRow` | One host: status, agent version and image tag, and its actions |
