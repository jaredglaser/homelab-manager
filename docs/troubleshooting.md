# Troubleshooting

Run the commands in the app's folder, unless a step names another place. The logs are a good start:

```bash
docker compose logs --tail 200 web worker
```

If you don't find your problem here, ask in [Discussions](https://github.com/jaredglaser/homelab-manager/discussions).

| Problem | Where to look |
|---|---|
| You can't sign in | [Sign-in](sign-in.md#if-something-goes-wrong) |
| "follow *Provider with a private certificate*" | [Sign-in](sign-in.md#provider-with-a-private-certificate) |
| "follow the agent TLS recovery steps" | [Docker hosts](hosts/docker.md#agent-tls-recovery) |
| A ZFS machine shows no pools | [ZFS machines](hosts/zfs.md#the-machine-shows-no-pools) |
| The Proxmox page shows no data | [Proxmox](hosts/proxmox.md#the-page-shows-no-data) |
| `git push` doesn't work, or deploys nothing | [Stacks with git](stacks-with-git.md#if-something-goes-wrong) |
| "The stacks repository is not in its folder" | [Start over](backup.md#start-over) |

## Every page says that a setting can't work

A value in `.env` is missing or wrong. The page names it. Correct it and run `docker compose up -d`.

## "required variable POSTGRES_... is missing a value"

Docker Compose can't find the `.env` file, or a line is missing in it. Compare your file with the one in [the install guide](install.md#2-create-the-env-file), and run the command in the folder where the file is.

## "password authentication failed for user"

The database keeps the password from its first start. If you changed `POSTGRES_PASSWORD` in `.env`, put the old one back and run `docker compose up -d`.

To change the password:

1. Run this command and enter the new password twice:

   ```bash
   docker compose exec postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "\\password"'
   ```

2. Put the new password into `.env`.

3. Start the app with it:

   ```bash
   docker compose up -d
   ```

## "port is already allocated"

Another program already uses port 3000. Set a different port in `.env`, such as `WEB_PORT=3001`, and run `docker compose up -d`.

## "Live data does not reach this page"

If you use a reverse proxy, it probably doesn't pass WebSockets through. See [Use your own reverse proxy](reverse-proxy.md).

Without a proxy, check that the app is running with `docker compose ps`. If `web` restarts again and again, `docker compose logs web` says why.

## A Docker host is offline

1. On the host, check that the agent is running:

   ```bash
   docker ps --filter name=hlm-agent
   docker logs --tail 50 hlm-agent
   ```

2. Check [the connection from the app to the host](#the-app-cant-reach-a-machine).

## The app can't reach a machine

For a ZFS machine, press **Check** on its row on the **Hosts** page. It says what is wrong.

For a Docker host or Proxmox, test the connection from the container that collects the data. Replace the address, and use port `9090` for an agent or `8006` for Proxmox:

```bash
docker compose exec worker bun -e 'fetch("https://192.168.1.10:9090/health", { tls: { rejectUnauthorized: false } }).then((r) => console.log("reachable"), (e) => console.log("not reachable:", e.message))'
```

For an agent that you haven't verified yet, write `http://` instead of `https://`.

If the machine isn't reachable, look for a firewall on the machine or between the two networks.

If you use a name instead of an address, check that the container can find it. This prints the address, or nothing if the name isn't known:

```bash
docker compose exec worker getent hosts nas.example.com
```

## Check the app from a monitoring tool

Tools such as Uptime Kuma can watch `http://<your-server-ip>:3000/api/health`. It answers with status 200 while the app and its database work, and with 503 otherwise. It needs no sign-in.
