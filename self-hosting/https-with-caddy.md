# HTTPS with Caddy

## What you end up with

## 1. Make the names lead to your server

## 2. Start Caddy

<!-- file: caddy/docker-compose.yml -->
```yaml
services:
  caddy:
    image: caddy:2
    restart: unless-stopped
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

## 3. Trust Caddy's root certificate

### On your devices

### In the dashboard

<!-- file: homelab-manager/docker-compose.override.yml -->
```yaml
services:
  web:
    environment:
      NODE_EXTRA_CA_CERTS: /etc/ssl/oidc-ca.crt
    volumes:
      - ./oidc-ca.crt:/etc/ssl/oidc-ca.crt:ro
```

## With a domain you own (Cloudflare example)

<!-- file: caddy/Dockerfile -->
```dockerfile
FROM caddy:2-builder AS builder
RUN xcaddy build --with github.com/caddy-dns/cloudflare

FROM caddy:2
COPY --from=builder /usr/bin/caddy /usr/bin/caddy
```

## If something goes wrong
