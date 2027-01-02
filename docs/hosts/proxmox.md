# Add your Proxmox cluster

Homelab Manager reads the cluster through the Proxmox API, with a token that can only read. You need the admin role in Homelab Manager. You can add one cluster.

## 1. Create a token in Proxmox

1. Open the Proxmox web interface and select **Datacenter**.
2. Open **Permissions → API Tokens** and press **Add**.
3. Choose the user `root@pam`, enter `homelab-manager` as the token ID, and leave **Privilege Separation** on.

   <img src="../images/hosts/proxmox-token.png" width="450" alt="The form for a new API token in Proxmox">
4. Press **Add**, and copy the secret right away. Proxmox shows it only once.
5. In the menu, select **Permissions** itself, the entry above **API Tokens**. Press **Add** and choose **API Token Permission**.
6. Enter `/` as the path, choose your new token and the role **PVEAuditor**, and press **Add**.

   <img src="../images/hosts/proxmox-permission.png" width="330" alt="The form for the permission of the token in Proxmox">

The token can now read everything in the cluster and change nothing.

## 2. Add the cluster

1. In Homelab Manager, open **Hosts** and press **Add cluster**.
2. Enter the address of one of the nodes, the port `8006`, the token ID `root@pam!homelab-manager` and the secret.
3. Press **Test connection**. If it fails, the message says what to check. If Proxmox rejects the token although the ID and the secret are right, the token still needs the role **PVEAuditor**, as described [above](#1-create-a-token-in-proxmox).

   <img src="../images/hosts/proxmox-connect.png" width="400" alt="The form in Homelab Manager after a successful test of the connection">
4. Press **Save**. The **Proxmox** page shows your cluster after a few seconds.

## Change or remove the cluster

Press **Remove** (the red trash can) on the cluster's row to remove it. The app keeps the stats that it has collected.

Press **Edit** (the pencil) to change it. The app never shows the saved secret. If you leave the field empty, it keeps the old one. When you change the address, the port or the token ID, you have to enter the secret again.

## The page shows no data

| The page says | Do this |
|---|---|
| "Proxmox isn't set up" | Add the cluster as described above. |
| "Can't read the saved token secret" | The app's two containers, `web` and `worker`, have different `MASTER_KEY` values. In the app's `docker-compose.yml`, make the line the same under both, and run `docker compose up -d`. |
| The worker can't reach Proxmox | Test the network [from the worker's container](../troubleshooting.md#the-app-cant-reach-a-machine). **Test connection** runs in another container, so it can succeed even when the worker has no connection. |

## Use another Proxmox user

The token can belong to another user than `root@pam`, such as `monitor@pve`. Choose that user when you create the token, and give both the user and the token the role **PVEAuditor** on the path `/`. For the user, choose **User Permission** instead of **API Token Permission**. In Homelab Manager, the token ID is then `monitor@pve!homelab-manager`.
