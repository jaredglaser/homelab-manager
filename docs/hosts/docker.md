# Add a Docker host

Homelab Manager reaches Docker through a small agent, which runs in a container on each Docker host. You need the admin role, and Docker Compose 2.20 or newer on the host.

1. In Homelab Manager, open **Hosts** and press **Add Docker host**.
2. Enter a name for the host and press **Next**.
3. On the host, create a folder for the agent, such as `hlm-agent`. In it, save the file from the dialog as `docker-compose.yml`. Then press **Next** in the dialog.

   <img src="../images/hosts/docker-compose-file.png" width="500" alt="The second step of Add Docker host, with the compose file and a button that copies it">
4. The dialog now shows a second file. Save it in the same folder as `.env`, then start the agent there:

   ```bash
   docker compose up -d
   ```

5. Press **Next**. Enter the host's address in your network, such as `192.168.1.10`, and leave the port at `9090`. Don't enter `localhost`, even if the host is the machine that Homelab Manager runs on.

   <img src="../images/hosts/docker-verify.png" width="500" alt="The last step of Add Docker host, with the address and the port of the agent">
6. Press **Verify connection**. Homelab Manager sets up an encrypted connection to the agent, which takes up to a minute.

The host's row now says **Online**, and its containers are on the **Docker** page after a few seconds.

<img src="../images/hosts/docker-online.png" width="500" alt="The row of the new host, which says Online">

If you close the dialog too early, press **Finish setup** on the host's row. It shows the same files again.

To update an agent, see [Updating](../updating/README.md). To deploy something on the host, see [Stacks](../stacks.md).

## Keep stacks in another folder

The agent saves the files of your stacks and its own certificate in `/opt/homelab-manager/stacks` on the host. To use another folder, change `HLM_STACKS_DIR` in the agent's `.env` before you start the agent for the first time.

If the agent's log says "Stacks directory is not writable", run this as root on the host, with your own folder at the end:

```bash
chown "$(docker exec hlm-agent id -u):$(docker exec hlm-agent id -g)" /opt/homelab-manager/stacks
```

## Replace the host's key

Each host has its own key pair. Homelab Manager signs every request with the private key, and the agent checks it with the public key in its `.env`. Replace the pair if someone else may have the private key. While you do this, the agent refuses every request from the app.

1. Press the key icon on the host's row, then **Rotate keypair** and **Confirm rotation**.
2. Copy the new public key from the dialog into `AGENT_TRUSTED_PUBKEY` in the agent's `.env`.
3. Start the agent again in its folder:

   ```bash
   docker compose pull
   docker compose up -d
   ```

4. In the folder of Homelab Manager, restart the worker so that it uses the new key too:

   ```bash
   docker compose restart worker
   ```

## Agent TLS recovery

The agent makes its own certificate, and Homelab Manager accepts only that one. If Homelab Manager no longer has it, for example after you restored an old database, let the agent make a new one:

1. On the host, delete the certificate and restart the agent. If you changed `HLM_STACKS_DIR`, use that folder in the command.

   ```bash
   rm /opt/homelab-manager/stacks/hlm-agent-tls/cert.pem /opt/homelab-manager/stacks/hlm-agent-tls/key.pem
   docker restart hlm-agent
   ```

2. On the **Hosts** page, press **Rotate TLS** (the shield) on the host's row, then **Enroll over plain HTTP**.

   If the row has a **Finish setup** button instead, press that, go to the last step and press **Verify connection**.

3. Wait until the row shows the result, usually less than a minute.
4. Press the key icon on the row and compare the fingerprint of the certificate with the one in the agent's log. This command shows the log on the host:

   ```bash
   docker logs hlm-agent
   ```

If the fingerprints are the same, you are done. If they differ, something else on the network answered in place of the agent. Find out what uses the host's address, and then do these steps again.
