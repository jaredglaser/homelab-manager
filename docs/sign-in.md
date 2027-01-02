# Set up sign-in with Pocket ID

Homelab Manager has no passwords of its own. You sign in through [Pocket ID](https://pocket-id.org), a small service that you run yourself and that uses passkeys: your fingerprint, your face or a security key.

This guide goes from nothing to your first sign-in, with Pocket ID 3. Plan about half an hour, most of it for HTTPS.

Already have Pocket ID 3? Read [Before you start](#before-you-start), then go to [step 3](#3-create-the-admin-group). On version 2, first follow [Pocket ID's upgrade guide](https://pocket-id.org/docs/setup/upgrade-to-v3).

## Before you start

- **Homelab Manager's folder**, with `docker-compose.yml` and `.env` from the first two steps of the [install guide](install.md). It doesn't have to run yet.
- **HTTPS with two names**, one for Pocket ID and one for Homelab Manager. [HTTPS with Caddy](https-with-caddy.md) shows how.

The examples use `https://id.example.com` for Pocket ID and `https://homelab.example.com` for Homelab Manager. Replace them with your names everywhere.

## 1. Start Pocket ID

Create a folder `pocket-id` with these two files.

`docker-compose.yml`:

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

`.env`, with the output of `openssl rand -base64 32` as the key:

<!-- file: pocket-id/.env -->
```env
APP_URL=https://id.example.com
ENCRYPTION_KEY=paste-a-new-key-here
```

Keep a copy of `ENCRYPTION_KEY` somewhere else. A backup of Pocket ID is useless without it.

`APP_URL` must be the final address. Passkeys belong to its name, so they stop working if you change it later.

Start it:

```bash
docker compose up -d
```

## 2. Create your account

Do this right away, because the first person to open Pocket ID becomes its admin.

1. Open `https://id.example.com`, fill in a username and an email address, and press **Create admin account**.
2. Press **Continue** on the page with the features. You don't need any of them.
3. Press **Add passkey** and confirm on your device.

![Creating the admin account, skipping the features and adding a passkey](images/sign-in/1-create-account.gif)

Add a second passkey on another device when you can, in case you [lose the first](#you-lost-your-passkey).

## 3. Create the admin group

What you may do in Homelab Manager depends on your group. Members of `homelab-admins` can do everything.

1. Open **Groups** and press **Add group**.
2. Enter `homelab-admins` as the friendly name.
3. **Correct the Name field to `homelab-admins`.** Pocket ID fills in `homelab_admins`, with an underscore, and Homelab Manager doesn't accept that.

   <img src="images/sign-in/2-group-name.png" width="480" alt="The Add group form with homelab-admins in both fields">

4. Press **Add group**, open **Members**, press **Add members** and add yourself.

![Creating the group, correcting its name and adding yourself](images/sign-in/2-create-group.gif)

For other people there are two more groups, which you create the same way: `homelab-operators` and `homelab-viewers`. You can use other names, see [the settings for sign-in](environment-variables.md#sign-in).

## 4. Add Homelab Manager to Pocket ID

1. Open **Clients** and press **Add client**.
2. Enter `Homelab Manager` as the name and leave the type on **Confidential**.
3. Enter this callback URL, with your own name instead of `homelab.example.com`:

   ```text
   https://homelab.example.com/api/auth/callback
   ```

4. Press **Create client**. The next page shows the **Client secret** once, and the **Client ID** below it. Copy both now, because you need them in [step 5](#5-turn-sign-in-on-in-homelab-manager).

   <img src="images/sign-in/3-client-values.png" width="700" alt="The client secret and the client ID on the client's page">

5. So that you come back to Homelab Manager after you log out, Pocket ID needs this address, again with your own name:

   ```text
   https://homelab.example.com/login
   ```

   Scroll down on the same page, open **Advanced**, enter the address under **Logout callback URLs**, press **Add** and then **Save**.

   <img src="images/sign-in/3-logout-url.png" width="700" alt="Homelab Manager's address under Logout callback URLs, before saving">

6. Open **Access**, press **Allow groups** and allow `homelab-admins`, and any other group you made. Until you do, nobody can sign in.

![Adding the client, its logout address and the allowed group](images/sign-in/3-add-client.gif)

## 5. Turn sign-in on in Homelab Manager

Go to Homelab Manager's folder and add these lines to its `.env`. If it has a line `AUTH_DISABLED=true`, remove that one.

<!-- file: homelab-manager/.env -->
```env
OIDC_ISSUER_URL=https://id.example.com
OIDC_CLIENT_ID=paste-the-client-id-here
OIDC_CLIENT_SECRET=paste-the-client-secret-here
OIDC_REDIRECT_URI=https://homelab.example.com/api/auth/callback
```

`OIDC_REDIRECT_URI` must be exactly the callback URL from [step 4](#4-add-homelab-manager-to-pocket-id).

Start Homelab Manager, and check that it can reach Pocket ID:

```bash
docker compose up -d
docker compose exec web bun -e 'fetch(process.env.OIDC_ISSUER_URL + "/.well-known/openid-configuration").then((r) => console.log(r.ok ? "ok" : "HTTP " + r.status), (e) => console.log(e.code, e.message))'
```

It must print `ok`. If not, see [If something goes wrong](#if-something-goes-wrong).

## 6. Sign in

1. Open `https://homelab.example.com` and press **Sign in**.
2. Press **Sign in with passkey** and confirm on your device. If you are still signed in to Pocket ID, it skips this.
3. Pocket ID may ask whether to stay signed in on this device. Either answer works.
4. Pocket ID asks once whether Homelab Manager may use your account. Leave everything ticked, because the app needs your groups, and press **Continue to Homelab Manager**.

![The first sign-in, from Homelab Manager to Pocket ID and back](images/sign-in/4-first-sign-in.gif)

You are signed in when you see the menu. The page below it says "No data" until you [add your first host](hosts/docker.md).

From now on, always open Homelab Manager by its name and not by its IP address.

## Coming from `AUTH_DISABLED=true`

Do all the steps, from [step 1](#1-start-pocket-id) to [step 6](#6-sign-in). Your hosts and stacks stay. Display settings, such as the 12-hour clock, may go back to the defaults.

To go back, put `AUTH_DISABLED=true` into `.env` and run `docker compose up -d`. The other lines can stay.

## Another provider

Homelab Manager is tested with Pocket ID, but any OpenID Connect provider should work. Create a client there with these values, then [turn sign-in on](#5-turn-sign-in-on-in-homelab-manager):

| Setting in your provider | Value |
|---|---|
| Callback URL, or redirect URI | `https://homelab.example.com/api/auth/callback` |
| Logout callback URL, or post-logout redirect URI | `https://homelab.example.com/login` |
| Scopes | `openid`, `profile`, `email`, `groups` |

The provider must send your groups in a claim named `groups`. You need to be in a group named `homelab-admins`, or in the one that you set as [`OIDC_ROLE_ADMIN`](environment-variables.md#sign-in).

### Provider with a private certificate

Do this if the provider's certificate comes from your own certificate authority. [HTTPS with Caddy](https-with-caddy.md) already includes it for Caddy's own certificates.

1. Copy the root certificate into Homelab Manager's folder, as `oidc-ca.crt`.
2. Create `docker-compose.override.yml` in the same folder:

   ```yaml
   services:
     web:
       environment:
         NODE_EXTRA_CA_CERTS: /etc/ssl/oidc-ca.crt
       volumes:
         - ./oidc-ca.crt:/etc/ssl/oidc-ca.crt:ro
   ```

3. Start the app again:

   ```bash
   docker compose up -d
   ```

## You lost your passkey

1. In Pocket ID's folder on the server, run this command. It prints a link that works once, within an hour.

   ```bash
   docker compose exec pocket-id /app/pocket-id one-time-access-token <your-username>
   ```

2. Open the link and press **Sign in**.
3. Open **My account → Passkeys** and add a new passkey within 10 minutes.

## If something goes wrong

Start with the message on the screen. If it doesn't help, look at `docker compose logs web` in Homelab Manager's folder and `docker compose logs pocket-id` in Pocket ID's folder. Homelab Manager's log gives the reason on the line with `Sign-in failed` or `Sign-in refused`.

When a row tells you to change Homelab Manager's `.env`, run `docker compose up -d` in its folder afterwards.

| What you see | What to do |
|---|---|
| "Sign-in failed because your sign-in provider could not be reached" on Homelab Manager's sign-in page | Run the check in [step 5](#5-turn-sign-in-on-in-homelab-manager) and find its output in the rows below. If it prints `ok`, press **Sign in** again. |
| The check prints `ok`, but the message stays | `OIDC_ISSUER_URL` in Homelab Manager's `.env` has something after the name. It must be Pocket ID's address only, such as `https://id.example.com`. |
| The check prints `ENOTFOUND` | The container can't find Pocket ID's name. Check the spelling of `OIDC_ISSUER_URL` in Homelab Manager's `.env`. The name must come from your DNS, see [Point the names at your server](https-with-caddy.md#2-point-the-names-at-your-server). A line in the server's hosts file is not enough. |
| It prints `ECONNREFUSED` or `ConnectionRefused` | Caddy isn't running, or the name leads to the wrong machine. Run `docker compose up -d` in Caddy's folder, and check the address as in [Point the names at your server](https-with-caddy.md#2-point-the-names-at-your-server). |
| It prints `HTTP 502` | Caddy runs, but Pocket ID doesn't answer on port `1411`. Run `docker compose up -d` in Pocket ID's folder and look at its log. |
| It prints `HTTP 404` | Something else answers at that address. `OIDC_ISSUER_URL` in Homelab Manager's `.env` must be Pocket ID's address, such as `https://id.example.com`. |
| "Sign-in failed because the certificate of your sign-in provider is not trusted" on the sign-in page, or the check prints `UNABLE_TO_GET_ISSUER_CERT_LOCALLY` | Homelab Manager doesn't trust Caddy's root certificate. Give the certificate to Homelab Manager as described in [Caddy's own certificates](https-with-caddy.md#caddys-own-certificates). If the message stays, or you replaced `oidc-ca.crt`, run `docker compose restart web` in Homelab Manager's folder, because the app reads the certificate only when it starts. |
| "This sign-in is no longer valid" on the sign-in page | Open Homelab Manager by its name, not by its IP address, and press **Sign in** again. |
| "You're not allowed to access this service" in Pocket ID | Your group isn't allowed for Homelab Manager, see **Access** in [step 4](#4-add-homelab-manager-to-pocket-id), or you aren't a member of it, see [step 3](#3-create-the-admin-group). |
| "You don't have access to this application" in Homelab Manager | The sign-in worked, but no group fits. The app's log lists the groups that arrived. Check the group's **Name** (`homelab-admins`, not `homelab_admins`), see [step 3](#3-create-the-admin-group). Then open the app's address again. |
| "Sign-in failed because your sign-in provider refused this app" on the sign-in page | `OIDC_CLIENT_SECRET` is wrong. In Pocket ID, open the client from [step 4](#4-add-homelab-manager-to-pocket-id), then **Credentials**, press **Generate secret** and confirm in the window that opens. Put the new secret into Homelab Manager's `.env`. |
| "The requested OAuth 2.0 Client does not exist" in Pocket ID | `OIDC_CLIENT_ID` is wrong. Copy the **Client ID** from the client's page, see [step 4](#4-add-homelab-manager-to-pocket-id), and put it into Homelab Manager's `.env`. |
| Pocket ID says that the `redirect_uri` is not registered for this client | `OIDC_REDIRECT_URI` and the callback URL in Pocket ID differ. The message shows the one from Homelab Manager's `.env`. Compare it letter by letter with the one in Pocket ID, `https://` included. |
| Pocket ID shows an error, and its log says `HTTP callback URL rejected` | The callback URL starts with `http://`, which Pocket ID refuses. Set up [HTTPS](https-with-caddy.md) and use the `https://` address in Pocket ID and in `.env`. |
| "Sign out?" in Pocket ID after you pressed **Log out** | This is normal if you chose **Don't stay signed in** when you signed in. Press **Sign out**, and you are back at Homelab Manager. If you see "Signed out" instead, see the next row. |
| "Signed out" in Pocket ID after you pressed **Log out**, and no way back to Homelab Manager | You are logged out, but the address under **Logout callback URLs** is missing or wrong. In Pocket ID, open the client and then **Advanced**. Add Homelab Manager's address with `/login` at the end, as in [step 4](#4-add-homelab-manager-to-pocket-id), and press **Save**. |
| Pocket ID's log shows the same `ip=` for everyone | Put that address after `TRUST_PROXY:` in Pocket ID's `docker-compose.yml`, and run `docker compose up -d` in its folder. |
