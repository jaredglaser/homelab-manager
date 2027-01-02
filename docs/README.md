# Homelab Manager guides

## Set up

1. [Install Homelab Manager](install.md)
2. [HTTPS with Caddy](https-with-caddy.md), or [use your own reverse proxy](reverse-proxy.md)
3. [Sign-in with Pocket ID](sign-in.md)
4. Add your machines: [Docker hosts](hosts/docker.md), [ZFS machines](hosts/zfs.md), [Proxmox](hosts/proxmox.md)

You can skip HTTPS and sign-in on a network where you trust everyone.

## Use

- [Stacks](stacks.md): deploy Compose files from the browser
- [Stacks with git](stacks-with-git.md): deploy with `git push`

## Look after it

- [Updating](updating/README.md)
- [Backup and restore](backup.md)
- [Security](security.md): who can do what, and what the app can do on your machines
- [Change the master key](master-key.md)
- [Settings in `.env`](environment-variables.md)
- [Troubleshooting](troubleshooting.md)

## Develop

Start with [CONTRIBUTING.md](../CONTRIBUTING.md).

- [Development](development.md): run the app from the source code
- [Local sign-in](dev-oidc.md): the Pocket ID that comes with the development setup
- [Architecture](architecture.md), [project structure](project-structure.md) and [tech stack](tech-stack.md)
- [Cloud environment](cloud-environment.md): Claude Code on the web
