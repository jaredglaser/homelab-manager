# Add a Docker host

Homelab Manager reaches Docker through a small agent, which runs in a container on each Docker host. You need the admin role, and Docker Compose 2.20 or newer on the host.

1. In Homelab Manager, open **Hosts** and press **Add Docker host**.
2. Enter a name for the host and press **Next**.
3. On the host, create a folder for the agent, such as `hlm-agent`. Copy the file that the dialog shows into it, as `docker-compose.yml`, and press **Next**.
4. Copy the second file into the same folder, as `.env`. Then start the agent there:

   ```bash
   docker compose up -d
   ```

5. Press **Next**. Enter the host's address in your network, such as `192.168.1.10`, and leave the port at `9090`. Use this address also for the machine that Homelab Manager runs on, not `localhost`.
6. Press **Verify connection**. Homelab Manager sets up an encrypted connection to the agent, which takes up to a minute.

The host's row now says **Online**, and its containers are on the **Docker** page after a few seconds.

If you close the dialog too early, press **Finish setup** on the host's row. It shows the same files again.

To update an agent, see [Updating](../updating/README.md). To deploy something on the host, see [Stacks](../stacks.md).

## Keep stacks in another folder

The agent saves the files of your stacks in `/opt/homelab-manager/stacks` on the host. To use another folder, change `HLM_STACKS_DIR` in the agent's `.env` before you deploy the first stack, and run `docker compose up -d`.

If the agent's log says "Stacks directory is not writable", run this as root on the host, with your own folder at the end:

```bash
chown "$(docker exec hlm-agent id -u):$(docker exec hlm-agent id -g)" /opt/homelab-manager/stacks
```

## Replace the host's key

Each host has its own key pair. Homelab Manager signs every request with the private key, and the agent checks it with the public key in its `.env`. Replace the pair if someone else may have the private key.

1. Press the key icon on the host's row, then **Rotate keypair** and **Confirm rotation**. The agent refuses every request until you finish the next two steps.
2. Copy the new public key from the dialog into `AGENT_TRUSTED_PUBKEY` in the agent's `.env`.
3. Start the agent again in its folder:

   ```bash
   docker compose up -d
   ```

## Agent TLS recovery

The agent makes its own certificate, and Homelab Manager accepts only that one. If Homelab Manager no longer has it, for example after you restored an old database, let the agent make a new one:

1. On the host, delete the certificate and restart the agent:

   ```bash
   rm /opt/homelab-manager/stacks/hlm-agent-tls/cert.pem /opt/homelab-manager/stacks/hlm-agent-tls/key.pem
   docker restart hlm-agent
   ```

2. On the **Hosts** page, press **Rotate TLS** (the shield) on the host's row, then **Enroll over plain HTTP**.
3. Wait until the row shows the result, usually less than a minute.
4. Press the key icon on the row and compare the fingerprint of the certificate with the one in the agent's log:

   ```bash
   docker logs hlm-agent
   ```
