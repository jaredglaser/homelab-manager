# Homelab Manager

One self-hosted app for your Docker hosts, ZFS pools and Proxmox cluster. See everything live, read logs, open a terminal in a container, and deploy your Compose stacks from the browser or with `git push`.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/readme/docker-dark.png">
  <img src="docs/images/readme/docker-light.png" alt="The Docker page with the containers of two hosts. One container is open and shows its chart and its details.">
</picture>

**[Try the live demo](https://jaredglaser.github.io/homelab-manager/)** · **[Install it](self-hosting/README.md)**

> [!WARNING]
> Homelab Manager is at version 0.x, so some updates need extra steps. Before you update, make a backup and read [Updating](self-hosting/updating/README.md).

## What you can do

- **Docker:** watch CPU, memory, disk and network use for every container on every host. Read a container's logs, open a terminal in it, or restart it.
- **Stacks:** edit a Compose file in the browser, deploy it, and go back to an earlier version. Every change is kept in git.
- **Image updates:** see which images in your stacks have a newer version, and read the release notes from GitHub.
- **ZFS:** see the state, space and layout of every pool, and how fast every disk reads and writes.
- **Proxmox:** see your cluster's nodes, virtual machines, LXC containers and storage.

| Edit and deploy a stack | See every disk in a pool |
|---|---|
| <picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/readme/stack-dark.png"><img src="docs/images/readme/stack-light.png" alt="A stack's Compose file in the editor, with the Deploy button"></picture> | <picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/readme/zfs-dark.png"><img src="docs/images/readme/zfs-light.png" alt="The ZFS page with one pool opened to its disks"></picture> |

## Install

You need a machine with Docker 24 or newer and Docker Compose 2.20 or newer. The [install guide](self-hosting/README.md) takes you from an empty folder to the running app.

Keep Homelab Manager on your home network, and don't expose it to the internet. You can set up sign-in with Pocket ID or another OpenID Connect provider, or leave it off if you trust everyone on your network.

More guides: [Sign-in with Pocket ID](self-hosting/sign-in.md) · [HTTPS with Caddy](self-hosting/https-with-caddy.md) · [Stacks with git](docs/git-stacks-repo.md) · [Updating](self-hosting/updating/README.md)

## How it works

```mermaid
flowchart LR
  B["Your browser"] --> D["Homelab Manager<br>(3 containers)"]
  D -->|"port 9090"| A["Docker hosts<br>a small agent on each"]
  D -->|"SSH, read only"| Z["ZFS machines"]
  D -->|"API, read only"| P["Proxmox cluster"]
```

You install Homelab Manager on one machine. Each Docker host runs a small agent, which sends container stats and logs to Homelab Manager and deploys your stacks. ZFS machines need no agent: a setup script adds a user that can only read, and Homelab Manager connects as that user over SSH. Proxmox needs no agent either: Homelab Manager reads the cluster through its API, with a token you create.

The [architecture page](docs/architecture.md) explains the design in detail.

## Help and contributing

If something doesn't work, look at [Troubleshooting](self-hosting/README.md#troubleshooting), then ask in [Discussions](https://github.com/jaredglaser/homelab-manager/discussions). If you found a bug, [report it](https://github.com/jaredglaser/homelab-manager/issues/new/choose). To change the code, start with [CONTRIBUTING.md](CONTRIBUTING.md).

## How it's developed

This project is written with AI tools. The maintainer decides what gets built, reviews every change and approves each merge, with the closest look at critical code and at the text users see. Changes are built to acceptance criteria written beforehand, and they must pass the automated tests and a second AI review and be tried out in the running app. The rare change without criteria gets a full review by the maintainer.

## License

[Apache License 2.0](LICENSE)
