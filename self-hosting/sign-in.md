# Set up sign-in with Pocket ID

The dashboard has no passwords of its own. You sign in through [Pocket ID](https://pocket-id.org), a small service that you run yourself and that uses passkeys: your fingerprint, your face or a security key.

This guide goes from nothing to your first sign-in, with Pocket ID 3. Plan about half an hour, most of it for HTTPS.

Already have Pocket ID 3? Read [Before you start](#before-you-start), then go to [step 3](#3-create-the-admin-group). On version 2, first follow [Pocket ID's upgrade guide](https://pocket-id.org/docs/setup/upgrade-to-v3).

## Before you start

- **The dashboard's folder**, with `docker-compose.yml` and `.env` from steps 1 and 2 of the [Quick Start](README.md#quick-start). It doesn't have to run yet.
- **HTTPS with two names**, one for Pocket ID and one for the dashboard. [HTTPS with Caddy](https-with-caddy.md) shows how.

The examples use `https://id.example.com` for Pocket ID and `https://homelab.example.com` for the dashboard. Replace them with your names everywhere.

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

`TRUST_PROXY` lets Pocket ID see who is behind Caddy. If its log shows the same `ip=` for everyone, put that address there instead.

`APP_URL` must be the final address. Passkeys belong to its name, so they stop working if you change it later.

Start it:

```bash
docker compose up -d
```

Keep a copy of the key somewhere else. A backup of Pocket ID is useless without it.

## 2. Create your account

Do this right away, because the first person to open Pocket ID becomes its admin.

1. Open `https://id.example.com`, fill in a username and an email address, and press **Create admin account**.
2. Press **Continue** on the page with the features. You don't need any of them.
3. Press **Add passkey** and confirm on your device.

![Creating the admin account, skipping the features and adding a passkey](images/sign-in/1-create-account.gif)

Add a second passkey on another device when you can. If you lose your only one, run this in Pocket ID's folder on the server. It prints a link that works once, within an hour. Open it, press **Sign in**, and add a new passkey under **My account → Passkeys** within 10 minutes.

```bash
docker compose exec pocket-id /app/pocket-id one-time-access-token <your-username>
```

## 3. Create the admin group

What you may do in the dashboard depends on your group. Members of `homelab-admins` can do everything.

1. Open **Groups** and press **Add group**.
2. Enter `homelab-admins` as the friendly name.
3. **Correct the Name field to `homelab-admins`.** Pocket ID fills in `homelab_admins`, with an underscore, and the dashboard doesn't accept that.

   <img src="images/sign-in/2-group-name.png" width="480" alt="The Add group form with homelab-admins in both fields">

4. Press **Add group**, open **Members**, press **Add members** and add yourself.

![Creating the group, correcting its name and adding yourself](images/sign-in/2-create-group.gif)

For other people there are two more groups, which you create the same way: `homelab-operators` and `homelab-viewers`. You can use other names, see [the settings for roles](README.md#authentication-oidc).

## 4. Add the dashboard to Pocket ID

1. Open **Clients** and press **Add client**.
2. Enter `Homelab Manager` as the name and leave the type on **Confidential**.
3. Enter this callback URL, with your dashboard's name:

   ```text
   https://homelab.example.com/api/auth/callback
   ```

4. Press **Create client**. The next page shows the **Client secret** once, and the **Client ID** below it. Copy both now, because you need them in [step 5](#5-turn-sign-in-on-in-the-dashboard).

   <img src="images/sign-in/3-client-values.png" width="700" alt="The client secret and the client ID on the client's page">

5. Scroll down on the same page and open **Advanced**. Under **Logout callback URLs**, enter this address with your dashboard's name, press **Add** and then **Save**. It brings you back to the dashboard after you log out.

   ```text
   https://homelab.example.com/login
   ```

   <img src="images/sign-in/3-logout-url.png" width="700" alt="The dashboard's address under Logout callback URLs, before saving">

6. Open **Access**, press **Allow groups** and allow `homelab-admins`, and any other group you made. Until you do, nobody can sign in.

![Adding the client, its logout address and the allowed group](images/sign-in/3-add-client.gif)

## 5. Turn sign-in on in the dashboard

Go to the dashboard's folder and add these lines to its `.env`. If it has a line `AUTH_DISABLED=true`, remove that one.

<!-- file: homelab-manager/.env -->
```env
OIDC_ISSUER_URL=https://id.example.com
OIDC_CLIENT_ID=paste-the-client-id-here
OIDC_CLIENT_SECRET=paste-the-client-secret-here
OIDC_REDIRECT_URI=https://homelab.example.com/api/auth/callback
```

`OIDC_REDIRECT_URI` must be exactly the callback URL from [step 4](#4-add-the-dashboard-to-pocket-id).

Start the dashboard, and check that it can reach Pocket ID:

```bash
docker compose up -d
docker compose exec web bun -e 'fetch(process.env.OIDC_ISSUER_URL + "/.well-known/openid-configuration").then((r) => console.log(r.ok ? "ok" : "HTTP " + r.status), (e) => console.log(e.code, e.message))'
```

It must print `ok`. If not, see [If something goes wrong](#if-something-goes-wrong).

## 6. Sign in

1. Open `https://homelab.example.com` and press **Sign in**.
2. Press **Sign in with passkey** and confirm on your device. If you are still signed in to Pocket ID, it skips this.
3. Pocket ID may ask whether to stay signed in on this device. Either answer works.
4. Pocket ID asks once whether Homelab Manager may use your account. Leave everything ticked, because the dashboard needs your groups, and press **Continue to Homelab Manager**.

![The first sign-in, from the dashboard to Pocket ID and back](images/sign-in/4-first-sign-in.gif)

You are signed in when you see the menu. The page below it says "No data" until you [add your first host](README.md#docker-monitoring).

From now on, always open the dashboard by its name and not by its IP address.

## Coming from `AUTH_DISABLED=true`

Do all the steps, from [step 1](#1-start-pocket-id) to [step 6](#6-sign-in). Your hosts and stacks stay. Display settings, such as the 12-hour clock, may go back to the defaults.

To go back, put `AUTH_DISABLED=true` into `.env` and run `docker compose up -d`. The other lines can stay.

## If something goes wrong

Start with the message on the screen. If it doesn't help, look at `docker compose logs web` in the dashboard's folder and `docker compose logs pocket-id` in Pocket ID's folder. The dashboard's log gives the reason on the line with `Sign-in failed` or `Sign-in refused`.

| What you see | What to do |
|---|---|
| "Sign-in failed because your sign-in provider could not be reached" on the dashboard's sign-in page | Run the check in [step 5](#5-turn-sign-in-on-in-the-dashboard) and find its output in the rows below. If it prints `ok`, press **Sign in** again. If the message stays, `OIDC_ISSUER_URL` has something after the name: it must be Pocket ID's address only, such as `https://id.example.com`. Correct it in the dashboard's `.env` and run `docker compose up -d` there. |
| The check prints `ENOTFOUND` | The container can't find Pocket ID's name. Check the spelling of `OIDC_ISSUER_URL` in the dashboard's `.env`, and run `docker compose up -d` there after correcting it. The name must come from your DNS, see [step 2](https-with-caddy.md#2-point-the-names-at-your-server) of the Caddy guide. A line in the server's hosts file is not enough. |
| It prints `ECONNREFUSED` or `ConnectionRefused` | Caddy isn't running, or the name leads to the wrong machine. Run `docker compose up -d` in Caddy's folder, and check the address with [step 2](https-with-caddy.md#2-point-the-names-at-your-server) of the Caddy guide. |
| It prints `HTTP 502` | Caddy runs, but Pocket ID doesn't answer on port `1411`. Run `docker compose up -d` in Pocket ID's folder and look at its log. |
| It prints `HTTP 404` | Something else answers at that address. `OIDC_ISSUER_URL` must be Pocket ID's address, such as `https://id.example.com`. Correct it in the dashboard's `.env` and run `docker compose up -d` there. |
| "Sign-in failed because the certificate of your sign-in provider is not trusted" on the sign-in page, or the check prints `UNABLE_TO_GET_ISSUER_CERT_LOCALLY` | The dashboard doesn't trust Caddy's root certificate. Do step 3 of [Caddy's own certificates](https-with-caddy.md#caddys-own-certificates), then run `docker compose up -d` in the dashboard's folder. If the message stays, or you replaced `oidc-ca.crt`, run `docker compose restart web` there, because the dashboard reads the certificate only when it starts. |
| "This sign-in is no longer valid" on the sign-in page | Open the dashboard by its name, not by its IP address, and press **Sign in** again. |
| "You're not allowed to access this service" in Pocket ID | Your group isn't allowed for the dashboard, see **Access** in [step 4](#4-add-the-dashboard-to-pocket-id), or you aren't a member of it, see [step 3](#3-create-the-admin-group). |
| "You don't have access to this application" in the dashboard | The sign-in worked, but no group fits. The dashboard's log lists the groups that arrived. Check the group's **Name** (`homelab-admins`, not `homelab_admins`), see [step 3](#3-create-the-admin-group). Then open the dashboard's address again. |
| "Sign-in failed because your sign-in provider refused this app" on the sign-in page | `OIDC_CLIENT_SECRET` is wrong. In Pocket ID, open the client from [step 4](#4-add-the-dashboard-to-pocket-id), then **Credentials**, press **Generate secret** and confirm in the window that opens. Put the new secret into the dashboard's `.env` and run `docker compose up -d` there. |
| "The requested OAuth 2.0 Client does not exist" in Pocket ID | `OIDC_CLIENT_ID` is wrong. Copy the **Client ID** from the client's page, see [step 4](#4-add-the-dashboard-to-pocket-id), put it into the dashboard's `.env` and run `docker compose up -d` there. |
| Pocket ID says that the `redirect_uri` is not registered for this client | `OIDC_REDIRECT_URI` and the callback URL in Pocket ID differ. The message shows the one from the dashboard's `.env`. Compare it letter by letter with the one in Pocket ID, `https://` included. After changing `.env`, run `docker compose up -d` in the dashboard's folder. |
| "Sign out?" in Pocket ID after you pressed **Log out** | This is normal if you chose **Don't stay signed in** when you signed in. Press **Sign out**, and you are back at the dashboard. If you see "Signed out" instead, see the next row. |
| "Signed out" in Pocket ID after you pressed **Log out**, and no way back to the dashboard | You are logged out, but the address under **Logout callback URLs** is missing or wrong. In Pocket ID, open the client and then **Advanced**. Add your dashboard's address with `/login` at the end, as in [step 4](#4-add-the-dashboard-to-pocket-id), and press **Save**. |
