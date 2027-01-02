# Install Homelab Manager

<!-- x-release-please-start-version -->
> [!NOTE]
> This page can describe changes that aren't released yet. If something here doesn't match your app, read [the guides of the latest release](https://github.com/jaredglaser/homelab-manager/tree/v0.4.1).
<!-- x-release-please-end -->

You need one machine with [Docker](https://docs.docker.com/get-docker/) 24 or newer and [Docker Compose](https://docs.docker.com/compose/install/) 2.20 or newer. `docker version` and `docker compose version` show what you have.

Keep Homelab Manager on your home network, and don't expose it to the internet. [Security](security.md) says how you can still use it from outside.

## 1. Download the compose file

Create a folder for the app and download the file into it:

<!-- x-release-please-start-version -->
```bash
mkdir homelab-manager && cd homelab-manager
curl -fO https://raw.githubusercontent.com/jaredglaser/homelab-manager/v0.4.1/self-hosting/docker-compose.yml
```
<!-- x-release-please-end -->

## 2. Create the .env file

Run this command twice. The first output is your database password, and the second is your master key:

```bash
openssl rand -base64 32
```

Save this as `.env` in the same folder, with your two values:

```env
POSTGRES_DB=homelab
POSTGRES_USER=homelab
POSTGRES_PASSWORD=paste-the-password-here
MASTER_KEY=paste-the-master-key-here
```

The app encrypts the passwords and keys that it saves with the master key. Keep a copy of it somewhere else. If you lose it, those passwords and keys are lost too.

## 3. Choose how to sign in

**With sign-in (recommended).** Follow [Sign-in with Pocket ID](sign-in.md). It needs HTTPS and shows how to set that up. At the end the app is running and you are signed in, so continue here with [your machines](#5-add-your-machines).

**Without sign-in.** Everyone on your network is then an admin, and can even open a terminal in your containers. Deploying with `git push` doesn't work without sign-in. To choose this, add this line to `.env`:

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

To stop the app and keep your data, run this in the app's folder. `docker compose up -d` starts it again.

```bash
docker compose down
```

To remove the app **and delete all its data**, which means your stacks, your hosts and the collected stats, run:

```bash
docker compose down -v
```

## How long stats are kept

| Detail | Kept for |
|---|---|
| Every sample | 24 hours |
| One average per minute | 30 days |
| One average per hour | Forever |
