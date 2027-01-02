# Use your own reverse proxy

If you have no proxy yet, follow [HTTPS with Caddy](https-with-caddy.md) instead.

Your proxy must do these things:

- **Pass WebSockets through.** All live data uses one. Without it the pages load, but show no data.
- **Pass the Host header through.** Caddy, Traefik and Nginx Proxy Manager do this by default.
- **Serve the app over HTTPS.** Only then does the browser send the sign-in cookie over encrypted connections alone.
- **Set `X-Forwarded-For`.** The app saves this address with each sign-in, so you can see where it came from.

In Nginx Proxy Manager, turn on **Websockets Support** for the host.

## nginx

Save this as `/etc/nginx/conf.d/homelab-manager.conf`. Replace the name, the paths of the certificate and the address of your server.

```nginx
map $http_upgrade $connection_upgrade {
    default upgrade;
    ''      close;
}

server {
    listen 80;
    server_name homelab.example.com;
    return 301 https://$host$request_uri;
}

server {
    listen 443 ssl;
    server_name homelab.example.com;

    ssl_certificate     /etc/nginx/certs/homelab.crt;
    ssl_certificate_key /etc/nginx/certs/homelab.key;

    # The largest git push the app accepts
    client_max_body_size 50m;

    location / {
        proxy_pass http://<your-server-ip>:3000;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
        proxy_set_header Host $http_host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_buffering off;
        proxy_read_timeout 1h;
    }
}
```
