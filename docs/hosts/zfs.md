# Add a ZFS machine

Homelab Manager reads your pools over SSH, as a user that can't change anything. The machine needs OpenZFS 2.3 or 2.4, which is part of Proxmox VE 9. `zfs version` shows what it has. You need the admin role in Homelab Manager and root on the machine.

1. In Homelab Manager, open **Hosts** and press **Add ZFS node**.
2. Enter a name, the machine's address and its SSH port. **Worker address** is optional: with the address of the machine that Homelab Manager runs on, the app's key works only from there. Then press **Next**.
3. The dialog now shows a setup script. Open a root shell on the machine, such as **Shell** in Proxmox, paste the script and press Enter.
4. Back in the dialog, press **I ran it, connect**.
5. Compare the fingerprint in the dialog with the last line that the script printed. If they are the same, press **Confirm**.

   <img src="../images/hosts/zfs-fingerprint.png" width="500" alt="The fingerprint of the machine in the last step of Add ZFS node">

The dialog lists the pools it found. Press **Done**. Their stats are on the **ZFS** page after a few seconds.

If the script stops, its message says what to fix. Then run it again.

## What the setup script does

It creates a user named `hlm`, which has no password and can't open a shell. The app's key for this user can only run these two commands:

| Command | What it reads | How often |
|---|---|---|
| `zpool_influxdb --no-histograms` | Speed and space | Every second |
| `zpool status -j --json-int` | State and layout | Every 5 seconds |

The script adds these files, and all of them belong to root:

- `/usr/local/libexec/homelab-manager/zfs-read` runs the two commands and refuses everything else.
- `/var/lib/hlm/.ssh/authorized_keys` holds the app's key.
- `/etc/ssh/sshd_config.d/homelab-manager-hlm.conf` turns off forwarding and terminals for the user.

## The app says that the host key changed

The machine now identifies itself with a different key from the one you confirmed, so the app stops reading from it.

If you reinstalled the machine, press **Setup script** on its row and run the script again. Then press **Confirm new key** and compare the fingerprint with the script's last line.

If you didn't reinstall it, don't confirm. Another machine may be answering at this address.

## The machine shows no pools

Look at the notice on the machine's row on the **Hosts** page:

| The notice says | Do this |
|---|---|
| The key is not confirmed yet | Press **Confirm key** and compare the fingerprint. |
| The machine refused the app's key | Press **Setup script**, run the script again, then press **Check**. |
| `zpool_influxdb` is missing | Update the package `zfsutils-linux` on the machine. |
| The machine stopped answering ZFS reads | Run `zpool status` on the machine. A pool may be suspended, or a disk may hang. |

## Remove a ZFS machine

Press **Remove** (the red trash can) on its row. The app stops reading at once and keeps the stats it has collected.

The dialog also shows commands that remove the app's user and files from the machine. Run them there as root. If you already closed the dialog, here they are again:

<details>
<summary>Removal commands</summary>

```sh
sh <<'HLM_REMOVE'
{
# homelab-manager: removes what the setup script installed. Run as root.
set -eu
PATH="$PATH:/usr/local/sbin:/usr/sbin:/sbin"
export PATH
fail() {
  echo "$1" >&2
  exit 1
}
[ "$(id -u)" -eq 0 ] ||
  fail 'Run this as root. Switch to root with su -, or sudo -i where root has no password (as on'\
' Ubuntu), then paste it again.'
case "$(getent passwd hlm)" in
  ''|*:/usr/local/libexec/homelab-manager/zfs-read) ;;
  *) fail 'The user hlm does not have the shell the setup script gives it, so nothing was removed.
If hlm belongs to something else, leave it. If its shell was changed after the setup, run:
    usermod --shell /usr/local/libexec/homelab-manager/zfs-read hlm
Then paste this again.' ;;
esac

# Deletes a file, and one a stopped setup left beside it, only if it holds the setup script's text.
remove_ours() {
  for file in "$1" "$1.new"; do
    if grep -qsF "$2" "$file"; then rm -f "$file"; fi
  done
}

# The key goes first, so the app cannot connect again.
remove_ours /var/lib/hlm/.ssh/authorized_keys \
  'command="/usr/local/libexec/homelab-manager/zfs-read"'

# End the app's login session, then delete the user. No other process is ended.
if getent passwd hlm >/dev/null; then
  loginctl terminate-user hlm 2>/dev/null || true
fi
tries=0
while getent passwd hlm >/dev/null; do
  code=0
  why=$(userdel hlm 2>&1) || code=$?
  [ "$code" -ne 0 ] || break
  if [ "$code" -ne 8 ]; then
    echo "$why" >&2
    fail 'The user hlm was not deleted, for the reason above. Fix it, then paste this again.'
  fi
  tries=$((tries + 1))
  if [ "$tries" -ge 22 ]; then
    echo "$why" >&2
    fail 'A process still uses hlm, so the user was not deleted. It may be a read of a pool that'\
' hangs, so check zpool status. Once the process has ended, paste this again.'
  fi
  sleep 1
done

remove_ours /etc/ssh/sshd_config.d/homelab-manager-hlm.conf 'Installed by homelab-manager.'
remove_ours /usr/local/libexec/homelab-manager/zfs-read 'Installed by homelab-manager.'
rmdir /usr/local/libexec/homelab-manager /var/lib/hlm/.ssh /var/lib/hlm 2>/dev/null || true
for path in /usr/local/libexec/homelab-manager /var/lib/hlm \
  /etc/ssh/sshd_config.d/homelab-manager-hlm.conf; do
  if [ -e "$path" ] || [ -L "$path" ]; then
    echo "$path was left, because it is in use or its content is not from the setup script." >&2
  fi
done

# A stopped sshd reads its settings when it starts, so only a running one is reloaded.
reload_sshd() {
  for unit in ssh sshd; do
    if systemctl is-active --quiet "$unit" 2>/dev/null; then
      sshd -t && systemctl reload "$unit"
      return
    fi
  done
  echo 'If sshd is running, reload it to drop the hlm settings.' >&2
}
reload_sshd ||
  fail 'The hlm user and its files were removed, but sshd was not reloaded, for the reason above.'\
' Fix it, then reload sshd.'

echo "The app's access was removed from this node."
} </dev/null
HLM_REMOVE
```

</details>
