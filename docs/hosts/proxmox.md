# Add your Proxmox cluster

Homelab Manager reads the cluster through the Proxmox API, with a token that can only read. You need the admin role in Homelab Manager. You can add one cluster.

## 1. Create a token in Proxmox

1. Open the Proxmox web interface and select **Datacenter**.
2. Open **Permissions → API Tokens** and press **Add**.
3. Choose the user `root@pam`, enter `homelab-manager` as the token ID, and leave **Privilege Separation** on.
4. Press **Add**, and copy the secret right away. Proxmox shows it only once.
5. Open **Permissions**, press **Add** and choose **API Token Permission**.
6. Enter `/` as the path, choose your new token and the role **PVEAuditor**, and press **Add**.

The token can now read everything in the cluster and change nothing.

If you choose another user than `root@pam`, give that user the role **PVEAuditor** on the path `/` too.

## 2. Add the cluster

1. In Homelab Manager, open **Hosts** and press **Add cluster**.
2. Enter the address of one of the nodes, the port `8006`, the token ID `root@pam!homelab-manager` and the secret.
3. Press **Test connection**. If it fails, the message says what to check.
4. Save. The **Proxmox** page shows your cluster after a few seconds.

## Change or remove the cluster

Press **Edit** or **Remove** on the cluster's row.

The secret is never shown again. If you leave the field empty while editing, the app keeps the old one. When you change the address, the port or the token ID, you have to enter the secret again.

After you remove the cluster, the app keeps the stats it has collected.

## The page shows no data

| The page says | Do this |
|---|---|
| "Proxmox isn't set up" | Add the cluster as described above. |
| "Can't read the saved token secret" | The worker and the web server have different `MASTER_KEY` values. Give both the same key in the compose file and run `docker compose up -d`. |
| The worker can't reach Proxmox | Test the network [from the worker's container](../troubleshooting.md#the-app-cant-reach-a-machine). **Test connection** runs in another container, so it can succeed even when the worker has no connection. |
