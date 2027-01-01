# HTTPS with Caddy

[Caddy](https://caddyserver.com) is a small web server that gets and renews certificates on its own. In this guide it answers for two names, `https://id.example.com` for Pocket ID and `https://homelab.example.com` for Homelab Manager, and passes each request on to the right port on your server.

You need HTTPS because passkeys only work with it, and [Pocket ID](sign-in.md) signs you in with passkeys. If you already run a reverse proxy, add the two names there instead and see [what Homelab Manager needs from a proxy](README.md#reverse-proxy).

There are two ways to get certificates:

| | Good for | What it takes |
|---|---|---|
| **A domain you own** | Most people, and everyone who signs in from a phone | A domain, usually about $10 a year. Every device trusts the certificates. |
| **Caddy's own certificates** | Trying it out, or a network without internet | Nothing to buy, but you install a certificate on every device you use. |

Both keep your server private: neither needs a port opened to the internet. The first steps are the same for both, so start with [the names](#1-pick-the-names).

## 1. Pick the names

Passkeys belong to a name, so Pocket ID needs a name that never changes. An IP address does not work.

- **With a domain you own**, use names below it, such as `id.example.com`.
- **Without one**, use names ending in `.home.arpa`, such as `id.home.arpa`. That ending is reserved for home networks.

Replace `example.com` with yours everywhere in this guide.

## 2. Point the names at your server

Both names must lead to your server's address in your network, such as `192.168.1.20`.

- **With a domain you own**, add an `A` record for each name at your DNS provider. A private address is fine. At Cloudflare, set **Proxy status** to **DNS only**.
- **Without one**, add the names in whatever answers name lookups at home: your router, Pi-hole or AdGuard Home. If your router can't add names, you need one of the other two, or a domain.

Check it on the server. The command prints the address, or nothing if the name isn't known:

```bash
getent hosts id.example.com
```

On a Windows or macOS device, use `nslookup id.example.com`.

If the command prints nothing for your own domain at home, but the name has an address on another network, such as mobile data, your router blocks public names that lead to private addresses. Look for "DNS rebind protection" in its settings and add an exception for your domain.

## 3. Start Caddy

Create a folder `caddy` with these two files.

`docker-compose.yml`:

<!-- file: caddy/docker-compose.yml -->
```yaml
services:
  caddy:
    image: caddy:2
    restart: unless-stopped
    logging:
      driver: local # deletes old log lines, Docker's default keeps them all
    ports:
      - "80:80"
      - "443:443"
      - "443:443/udp"
    extra_hosts:
      - "host.docker.internal:host-gateway"
    volumes:
      - ./conf:/etc/caddy
      - caddy_data:/data
      - caddy_config:/config

volumes:
  caddy_data:
  caddy_config:
```

`conf/Caddyfile`:

<!-- file: caddy/conf/Caddyfile -->
```caddyfile
{
	local_certs
}

id.example.com {
	reverse_proxy host.docker.internal:1411
}

homelab.example.com {
	reverse_proxy host.docker.internal:3000
}
```

`host.docker.internal` is your server, seen from inside the container. `1411` is Pocket ID's port and `3000` is Homelab Manager's, or your `WEB_PORT`.

Continue with [a domain you own](#a-domain-you-own) or [Caddy's own certificates](#caddys-own-certificates).

### A domain you own

This example uses Cloudflare. Caddy proves that the domain is yours by adding a DNS record for a moment, so nobody has to reach your server from outside. That needs a Caddy with the Cloudflare module built in, which Docker builds for you. For another provider, use its module from [Caddy's list](https://caddyserver.com/download).

1. At Cloudflare, [create an API token](https://developers.cloudflare.com/fundamentals/api/get-started/create-token/): press your profile icon, then **Settings → API credentials → API tokens → Create token → Start from scratch → Start with a Zone policy**. Choose your domain and the permissions **Zone Read** and **DNS Write**. Copy the token right away, because it is shown only once.
2. Save it in `caddy/.env`:

   ```env
   CLOUDFLARE_API_TOKEN=paste-the-token-here
   ```

3. Create `caddy/Dockerfile`:

   ```dockerfile
   FROM caddy:2-builder AS builder
   RUN xcaddy build --with github.com/caddy-dns/cloudflare

   FROM caddy:2
   COPY --from=builder /usr/bin/caddy /usr/bin/caddy
   ```

4. In `docker-compose.yml`, replace the line `image: caddy:2` with:

   ```yaml
       build: .
       environment:
         CLOUDFLARE_API_TOKEN: ${CLOUDFLARE_API_TOKEN}
   ```

5. In `conf/Caddyfile`, replace the line `local_certs` with:

   ```caddyfile
   	acme_dns cloudflare {env.CLOUDFLARE_API_TOKEN}
   ```

6. Start it and watch the log until it says `certificate obtained successfully` for both names:

   ```bash
   docker compose up -d --build
   docker compose logs -f caddy
   ```

   `Ctrl-C` leaves the log without stopping anything.

The names you use appear in public certificate lists. The address behind them is private, so they can't be opened from outside.

To update Caddy later, run `docker compose build --pull --no-cache` and then `docker compose up -d`.

Next: [set up sign-in](sign-in.md).

### Caddy's own certificates

Caddy signs its own certificates, and your devices only trust them once they know Caddy's root certificate.

1. Start Caddy and copy the root certificate out of it:

   ```bash
   docker compose up -d
   docker compose cp caddy:/data/caddy/pki/authorities/local/root.crt root.crt
   ```

   If the second command could not find the file, Caddy is still starting. Run it again after a few seconds.

2. Copy `root.crt` from the server to every device you want to sign in from, for example with `scp` or a USB stick. The file is not secret, but only its owner can read it. If you ran Docker with `sudo`, run `sudo chmod 644 root.crt` first. Then install it there:

   | Device | How |
   |---|---|
   | Windows | In a terminal opened as administrator: `certutil -addstore -f "ROOT" root.crt` |
   | macOS | `sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain root.crt` |
   | Debian, Ubuntu | `sudo cp root.crt /usr/local/share/ca-certificates/caddy.crt && sudo update-ca-certificates` |
   | Chrome on Linux | Also open **Settings → Privacy and security → Security → Manage certificates → Installed by you** and press **Import** next to **Trusted Certificates** |
   | Firefox | If it still warns, open **Settings → Privacy and security → Connection and software security → Advanced settings → Certificates → Manage certificates → Authorities** and press **Import**. Tick **Trust this CA to identify websites**, which is off at first. |
   | iPhone, iPad | Open the file, install the profile in **Settings**, then turn it on under **General → About → Certificate Trust Settings** |
   | Android | Search the settings for "CA certificate" and install the file |

   Restart the browser afterwards. Your browser must open the names without a warning: clicking a warning away is not enough for passkeys. We haven't tried this on phones.

3. Homelab Manager must trust the certificate too, because it talks to Pocket ID itself. If you don't have Homelab Manager's folder yet, do steps 1 and 2 of the [Quick Start](README.md#quick-start) first. Copy `root.crt` to Homelab Manager's folder, next to its `docker-compose.yml`, as `oidc-ca.crt`. Create `docker-compose.override.yml` there, which Compose reads on its own:

   <!-- file: homelab-manager/docker-compose.override.yml -->
   ```yaml
   services:
     web:
       environment:
         NODE_EXTRA_CA_CERTS: /etc/ssl/oidc-ca.crt
       volumes:
         - ./oidc-ca.crt:/etc/ssl/oidc-ca.crt:ro
   ```

   If Homelab Manager already runs, run `docker compose up -d` in its folder.

Keep the `caddy_data` volume. Without it Caddy makes a new root certificate, and you have to copy and install that one everywhere again. After replacing `oidc-ca.crt`, run `docker compose restart web` in Homelab Manager's folder, because the app reads the file only when it starts.

To update Caddy later, run `docker compose pull` and then `docker compose up -d`.

Next: [set up sign-in](sign-in.md).

## If something goes wrong

Run these commands in Caddy's folder. After changing the Caddyfile, reload it with `docker compose exec -w /etc/caddy caddy caddy reload`. `docker compose logs caddy` shows what Caddy is doing.

| What you see | What to do |
|---|---|
| `module not registered: dns.providers.cloudflare` | Caddy runs without the Cloudflare module. Check that `build: .` replaced the `image:` line, then run `docker compose up -d --build`. |
| `API token '' appears invalid` | The token doesn't reach Caddy. Check `caddy/.env` and the `environment:` lines, then run `docker compose up -d`. |
| `expected 1 zone, got 0` or `timed out waiting for record to fully propagate` | Your own DNS server answers for the domain. Add the line `tls_resolvers 1.1.1.1` below `acme_dns` in the Caddyfile and reload it. |
| `address already in use` or `port is already allocated` for port 80 or 443 | Another program or container uses the port, often another reverse proxy. Use that one instead, or stop it and run `docker compose up -d` again. |
| The browser shows error 502 | Nothing answers on port `1411` or `3000`. That is normal until Pocket ID and Homelab Manager run. Afterwards, check with `docker compose ps` in their folders that they run, and compare the ports in the Caddyfile. |
