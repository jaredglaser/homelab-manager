# Set up sign-in with Pocket ID

## What you end up with

## Before you start

### Pick two names

### Pick a way to get HTTPS

## 1. Start Pocket ID

<!-- file: pocket-id/docker-compose.yml -->
```yaml
services:
  pocket-id:
    image: pocketid/pocket-id:v3
    restart: unless-stopped
    ports:
      - "1411:1411"
    environment:
      APP_URL: ${APP_URL}
      ENCRYPTION_KEY: ${ENCRYPTION_KEY}
      TRUST_PROXY: 172.16.0.0/12 # Docker's own addresses, where Caddy's requests come from
    volumes:
      - pocket-id-data:/app/data
      - pocket-id-cache:/app/cache

volumes:
  pocket-id-data:
  pocket-id-cache:
```

<!-- file: pocket-id/.env -->
```env
APP_URL=https://id.example.com
ENCRYPTION_KEY=paste-a-new-key-here
```

## 2. Create your account

## 3. Create the admin group

## 4. Add the dashboard to Pocket ID

## 5. Turn sign-in on in the dashboard

<!-- file: homelab-manager/.env -->
```env
OIDC_ISSUER_URL=https://id.example.com
OIDC_CLIENT_ID=paste-the-client-id-here
OIDC_CLIENT_SECRET=paste-the-client-secret-here
OIDC_REDIRECT_URI=https://homelab.example.com/api/auth/callback
```

## 6. Sign in

## Coming from AUTH_DISABLED=true

## If something goes wrong
