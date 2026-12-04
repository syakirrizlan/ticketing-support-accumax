# Running Accumax Support Desk in-house (Proxmox)

The whole system — web app and database — runs in one small container on your own
server. Engineers open it in a browser on the office network. Nothing is hosted outside.

## 1. Create the container and install (one command)

In Proxmox, click your node, open **Shell**, and run:

```bash
curl -fsSL https://raw.githubusercontent.com/syakirrizlan/ticketing-support-accumax/claude/intelligent-hamilton-cj62fa/deploy/proxmox-create.sh -o proxmox-create.sh
```

```bash
bash proxmox-create.sh
```

It creates a Debian 12 container (unprivileged, 4 cores, 2 GB RAM, 50 GB disk, starts at
boot), installs the app in it, and prints the address to open and the first admin password.
**Write the password down — it is shown once.**

To change a default, put the setting in front of the command:

| Setting | Default | Meaning |
|---|---|---|
| `IP` and `GATEWAY` | `dhcp` | A fixed address, e.g. `IP=192.168.1.50/24 GATEWAY=192.168.1.1` (recommended) |
| `STORAGE` | `local-lvm` | Where the container's disk goes, e.g. `local-zfs` |
| `CORES`, `MEMORY_MB`, `DISK_GB` | `4`, `2048`, `50` | Size of the container |
| `BRIDGE` | `vmbr0` | Network bridge |
| `CTID` | next free number | Container number |

```bash
IP=192.168.1.50/24 GATEWAY=192.168.1.1 bash proxmox-create.sh
```

## 2. Or: install into a container you made yourself

Any Debian 12 or Ubuntu 24.04 container or VM works. Inside it, as `root`:

```bash
apt-get update && apt-get install -y curl
```

```bash
curl -fsSL https://raw.githubusercontent.com/syakirrizlan/ticketing-support-accumax/claude/intelligent-hamilton-cj62fa/deploy/install.sh | bash
```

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
