# Homelab Manager

[![CI](https://github.com/jaredglaser/homelab-manager/actions/workflows/ci.yml/badge.svg)](https://github.com/jaredglaser/homelab-manager/actions/workflows/ci.yml)
[![Demo](https://img.shields.io/badge/demo-live-blue)](https://jaredglaser.github.io/homelab-manager/)

> A real-time monitoring dashboard for homelab infrastructure, built on TanStack Start.

> [!NOTE]
> **Try the live demo** at [jaredglaser.github.io/homelab-manager](https://jaredglaser.github.io/homelab-manager/) - no setup required. The demo runs entirely in the browser with deterministic mock data.

> [!NOTE]
> **Want to run this yourself?** See the [self-hosting guide](self-hosting/README.md) for setup instructions using pre-built Docker images.

> [!WARNING]
> This project is a **work in progress**. Features are incomplete, APIs may change, and the codebase is under active development. See [Roadmap](#roadmap) for planned features.

> [!WARNING]
> **Stack management and agent functionality are currently unstable and under active development.** Expect breaking changes, incomplete features, and rough edges. Use at your own risk.

## Overview

Homelab Manager is a **one-stop-shop dashboard** for monitoring and managing Docker hosts, Proxmox clusters, and Docker Compose stacks from a single interface. Agent sidecars on each managed host stream stats into TimescaleDB, and the frontend streams them in real time over a WebSocket.

## Documentation

| Document | Description |
|----------|-------------|
| [Architecture](docs/architecture.md) | System diagrams, data streaming pipeline, and how the two-stage collection works |
| [Development Guide](docs/development.md) | Prerequisites, environment setup, running locally, and testing |
| [Local OIDC Dev](docs/dev-oidc.md) | Pocket ID setup, dev users, one-time login URLs, and token refresh |
| [Git Stacks Repo](docs/git-stacks-repo.md) | In-app git repository: cloning, tokens, manifest schema, push-to-deploy |
| [Project Structure](docs/project-structure.md) | Directory-level map of the packages and src/ subsystems |
| [Tech Stack](docs/tech-stack.md) | All technologies and their roles |
| [Self-Hosting Guide](self-hosting/README.md) | Deploy with pre-built Docker images |
| [Sign-in with Pocket ID](self-hosting/sign-in.md) | Step by step from installing Pocket ID to the first sign-in, with pictures |
| [HTTPS with Caddy](self-hosting/https-with-caddy.md) | Names and certificates for Homelab Manager and Pocket ID on a home network |
| [Updating](self-hosting/updating/README.md) | Steps for every update, and the extra ones from 0.3 to 0.4 |

## Features

- **Docker Dashboard** - Real-time CPU, memory, block I/O, and network metrics for all containers with inline sparkline charts
- **ZFS Dashboard** - Hierarchical view of pools, vdevs, device groups and disks with capacity, IOPS, and bandwidth metrics, read from each node over SSH with two read-only commands
- **Proxmox Dashboard** - Cluster overview with per-node CPU, memory, and disk metrics via REST API polling
- **Stack Management** - GitOps-style Docker Compose stack management with in-app editor (Monaco + YAML validation), deploy, teardown, rollback, and deploy history
- **Image Update Checks** - Per-container update detection against the registry tag matching the compose pin (digest comparison for floating tags like `latest`), with release notes pulled from the image's source repository
- **Host Management** - Add and configure managed Docker hosts via a setup wizard; agent sidecars handle stats streaming, log access, and deployments
- **Secrets Management** - JWE-encrypted stack secrets and per-agent keypairs stored in TimescaleDB
- **TimescaleDB Persistence** - 1-second collection interval, rolled up into 1-minute and 1-hour continuous aggregates so hourly history is kept forever
- **Live-Updating UI** - One muxed WebSocket with shared server-side polling (1 DB query/sec per source, regardless of client count)
- **Cross-Browser Sync** - Each user's display preferences are stored on the server and synced live to that user's open tabs and devices over that socket
- **Theming** - Dark/light color modes with selectable light-mode palettes
- **Virtualized Tables** - Shared DataTable with CSS Grid + conditional contained virtualization for large datasets
- **Stale Detection** - Per-entity amber highlighting when a host or container stops reporting

## Quick Start

The fastest path is the pre-built Docker images: download the compose file, create a `.env` and run `docker compose up -d`. Follow the [Quick Start in the self-hosting guide](self-hosting/README.md#quick-start). For local development setup (source checkout, HMR, sample data), see the [Development Guide](docs/development.md).

## Releases

Releases are automated with [release-please](https://github.com/googleapis/release-please). The squash commit subject (the PR title) is the release input: release-please maintains a standing release PR from the conventional-commit history, and merging it tags `vX.Y.Z`, publishes versioned images to GHCR, and creates the GitHub Release with generated notes. What shipped in each version is in [CHANGELOG.md](CHANGELOG.md), and which image tag to run is covered in the [self-hosting guide](self-hosting/README.md#image-tags). The full mechanics are documented in [AGENTS.md](AGENTS.md) under CI/CD.

## Roadmap

- [x] TimescaleDB persistence with automatic compression
- [x] Docker Compose deployment (multi-container)
- [x] Database-backed streaming via shared server-side polling
- [x] Historical data UI with time-bucketed charts
- [x] Proxmox API integration
- [x] Stack management with GitOps deploy pipeline
- [x] Host management UI with agent sidecar enrollment
- [x] Encrypted-at-rest stack secrets and agent keypairs (JWE)
- [x] Manual agent updates driven from the manager
- [x] Pre-built Docker image on a container registry
- [x] Automated releases (release-please): versioned images, changelog, and GitHub Releases
- [x] Live demo deployed to GitHub Pages
- [x] Authentication (OIDC with Pocket ID support): required by default with `AUTH_DISABLED=true` as the opt-out; setup documented in the [self-hosting guide](self-hosting/README.md#authentication-oidc)
- [ ] Return to TanStack Start streaming server functions (pending upstream abort signal fix)

## AI Disclosure

AI tools are used during development, particularly in early-stage prototyping and testing. **All code is fully human-reviewed** before being merged. The codebase is under active refactoring to ensure it is readable, well-structured, and efficient.

## License

This project is licensed under the [Apache License 2.0](LICENSE).

All dependencies use permissive licenses compatible with Apache 2.0. CI checks the license of each installed package named in the lockfiles against the allow list in [scripts/check-licenses.ts](scripts/check-licenses.ts).
