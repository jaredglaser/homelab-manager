# Install Homelab Manager

<!-- x-release-please-start-version -->
> [!NOTE]
> This page can describe changes that aren't released yet. If something here doesn't match your app, read [the guides of the latest release](https://github.com/jaredglaser/homelab-manager/tree/v0.4.1).
<!-- x-release-please-end -->

You need one machine with [Docker](https://docs.docker.com/get-docker/) 24 or newer and [Docker Compose](https://docs.docker.com/compose/install/) 2.20 or newer. `docker version` and `docker compose version` show what you have.

Keep Homelab Manager on your home network, and don't expose it to the internet. To use it on the road, connect to your network with a VPN such as [Tailscale](https://tailscale.com) or [WireGuard](https://www.wireguard.com).

## 1. Download the compose file

Create a folder for the app and download the file into it:

<!-- x-release-please-start-version -->
```bash
mkdir homelab-manager && cd homelab-manager
curl -fO https://raw.githubusercontent.com/jaredglaser/homelab-manager/v0.4.1/self-hosting/docker-compose.yml
```
<!-- x-release-please-end -->

## 2. Create the .env file

Save this as `.env` in the same folder:

```env
POSTGRES_DB=homelab
POSTGRES_USER=homelab
POSTGRES_PASSWORD=paste-a-password-here
MASTER_KEY=paste-a-key-here
```

Run this command twice, and paste the first output as the password and the second as the key:

```bash
openssl rand -base64 32
```

The app uses `MASTER_KEY` to encrypt the passwords and keys that it saves. Keep a copy of the key somewhere else, because nobody can read them without it.

## 3. Choose how to sign in

**With sign-in (recommended).** Follow [Sign-in with Pocket ID](sign-in.md). It shows every step, starts the app, and ends with you signed in. Then continue here with [your machines](#5-add-your-machines).

**Without sign-in.** Everyone on your network can then use the app like an admin, and that includes opening a terminal in your containers. You also can't deploy with `git push`. If that's fine for you, add this line to `.env`:

```env
AUTH_DISABLED=true
```

You can set up sign-in later.

## 4. Start the app

```bash
docker compose up -d
```

Open `http://<your-server-ip>:3000`. The first start takes a minute or two, because the app sets up its database. To watch it, run `docker compose logs -f worker` and wait for `All migrations completed successfully`. Press `Ctrl-C` to leave the log. The app keeps running.

## 5. Add your machines

Everything is on the **Hosts** page:

| You want to see | Do this |
|---|---|
| Docker containers, and deploy stacks | [Add a Docker host](hosts/docker.md) |
| ZFS pools | [Add a ZFS machine](hosts/zfs.md) |
| Proxmox nodes, virtual machines and storage | [Add your Proxmox cluster](hosts/proxmox.md) |

## Stop or remove the app

Run these commands in the app's folder.

```bash
docker compose down
```

This stops the app and keeps your data. `docker compose up -d` starts it again.

```bash
docker compose down -v
```

This also deletes all data: your stacks, your hosts and the collected stats.

## How long stats are kept

| Detail | Kept for |
|---|---|
| Every sample | 24 hours |
| One average per minute | 30 days |
| One average per hour | Forever |
