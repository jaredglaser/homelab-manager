# Security

Homelab Manager is made for a home network. Don't expose it to the internet, also not through a proxy with a password. To reach it from outside, use a VPN such as [Tailscale](https://tailscale.com) or [WireGuard](https://www.wireguard.com).

Found a security problem? [Report it privately](../SECURITY.md).

## Who can do what

Your group in Pocket ID, or in another sign-in provider, decides your role:

| Role | Group | What you can do |
|---|---|---|
| Viewer | `homelab-viewers` | See every page |
| Operator | `homelab-operators` | Also control containers, open terminals, and edit and deploy stacks with their secrets |
| Admin | `homelab-admins` | Also add and remove hosts, and manage other people's sessions and git tokens |

Without one of these groups you can't sign in. To use other group names, change them [in `.env`](environment-variables.md#sign-in).

With `AUTH_DISABLED=true` there are no roles, and everyone who can open the app is an admin.

## What the app can do on your machines

- **Docker hosts:** the agent can start, stop, create and delete containers. Someone who controls Docker can control the whole machine, so give the operator role only to people you trust that much.
- **ZFS machines:** the app can read the state of the pools and nothing else. The setup script creates a user without a password, whose key can run two read-only commands.
- **Proxmox:** the app can do what its API token allows. With the role from [the guide](hosts/proxmox.md), that is only reading.

## Where secrets are kept

The values of your stacks' secrets, the keys for your hosts, the Proxmox token and the git tokens are in the database. They are encrypted with `MASTER_KEY`, which is only in your `.env`. On a Docker host, the secrets of a stack are also in the stack's `.env` file, because Docker Compose reads them from there.
