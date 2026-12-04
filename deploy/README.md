# Running Accumax Support Desk in-house (Proxmox)

The whole system — web app and database — runs in one small container on your own
server. Engineers open it in a browser on the office network. Nothing is hosted outside.

## 1. Create the container in Proxmox

| Setting | Value |
|---|---|
| Template | Debian 12 or Ubuntu 24.04 |
| Type | Unprivileged container |
| CPU / memory / disk | 1 core, 1 GB RAM, 8 GB disk |
| Network | A fixed IP address on the office network, so the address never changes |
| Options | Start at boot: Yes |

## 2. Install

Open the container's console in Proxmox, sign in as `root`, and run:

```bash
apt-get update && apt-get install -y curl
```

```bash
curl -fsSL https://raw.githubusercontent.com/syakirrizlan/ticketing-support-accumax/claude/intelligent-hamilton-cj62fa/deploy/install.sh | bash
```

After a few minutes it prints the address to open and the first admin password.
**Write the password down — it is shown once.**

## 3. First sign-in

1. On any office PC, open `http://<container-ip>`.
2. Sign in as `admin` with the printed password, then change it (**Password**, bottom left).
3. Open **Admin**, paste your license key under **License**, and add the engineers.

## Day to day

| Task | Command (as root in the container) |
|---|---|
| Update to the latest version | `bash /opt/accumax-support-desk/deploy/update.sh` |
| Restart | `systemctl restart accumax-support-desk` |
| See what the app is doing | `journalctl -u accumax-support-desk -f` |
| Back up now | `runuser -u postgres -- accumax-support-desk-backup` |

- **Backups** are taken every night at 01:30 into `/var/backups/accumax-support-desk`
  and kept for 14 days. They sit inside the container, so also include the container
  in Proxmox's own backup schedule — that protects against losing the whole server.
- **Restore a backup:** `gunzip -c FILE.sql.gz | runuser -u postgres -- psql supportdesk`
- **Settings** are in `/etc/accumax-support-desk/env` (port, upload size limit).
  Restart the service after changing them.

## Notes

- The site is served over plain `http`, which is normal for an office-only system.
  Do not expose the container to the internet as it is; put it behind a VPN or an
  HTTPS reverse proxy first.
- The install needs internet access once, to download Node.js, PostgreSQL and the app.
  After that the system runs without it.
