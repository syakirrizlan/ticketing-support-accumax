#!/usr/bin/env bash
# Creates the container for Accumax Support Desk on a Proxmox VE host and installs the app in it.
# Run as root on the Proxmox host itself (the node's Shell), not inside a container.
#
#   bash proxmox-create.sh
#
# Defaults: Debian 12, unprivileged, 4 cores, 2 GB RAM, 50 GB disk, address from DHCP.
# Change any of them by putting the setting in front of the command, for example:
#
#   IP=192.168.1.50/24 GATEWAY=192.168.1.1 STORAGE=local-zfs bash proxmox-create.sh
set -euo pipefail

CTID="${CTID:-}"                         # container number; empty = next free one
CT_NAME="${CT_NAME:-accumax-support-desk}"
CORES="${CORES:-4}"
MEMORY_MB="${MEMORY_MB:-2048}"
SWAP_MB="${SWAP_MB:-512}"
DISK_GB="${DISK_GB:-50}"
STORAGE="${STORAGE:-local-lvm}"          # where the container's disk goes
TEMPLATE_STORAGE="${TEMPLATE_STORAGE:-local}"
BRIDGE="${BRIDGE:-vmbr0}"
IP="${IP:-dhcp}"                         # "dhcp", or a fixed address like 192.168.1.50/24
GATEWAY="${GATEWAY:-}"                   # needed with a fixed address
INSTALL_APP="${INSTALL_APP:-yes}"        # "no" = create the container only
INSTALL_URL="${INSTALL_URL:-https://raw.githubusercontent.com/syakirrizlan/ticketing-support-accumax/claude/intelligent-hamilton-cj62fa/deploy/install.sh}"

say() { printf '\n==> %s\n' "$*"; }
die() { printf '\nERROR: %s\n' "$*" >&2; exit 1; }

[ "$(id -u)" -eq 0 ] || die "Run this as root on the Proxmox host."
for tool in pct pveam pvesm pvesh; do
  command -v "$tool" >/dev/null || die "'$tool' was not found. Run this on the Proxmox host's Shell, not inside a container."
done

storages() { pvesm status --content "$1" 2>/dev/null | awk 'NR > 1 { print $1 }' | tr '\n' ' '; }
pvesm status --content rootdir 2>/dev/null | awk 'NR > 1 { print $1 }' | grep -qx "$STORAGE" \
  || die "Storage '$STORAGE' cannot hold container disks. Choose one of: $(storages rootdir)(run again with STORAGE=name in front)."
pvesm status --content vztmpl 2>/dev/null | awk 'NR > 1 { print $1 }' | grep -qx "$TEMPLATE_STORAGE" \
  || die "Storage '$TEMPLATE_STORAGE' cannot hold templates. Choose one of: $(storages vztmpl)(run again with TEMPLATE_STORAGE=name in front)."
ip link show "$BRIDGE" >/dev/null 2>&1 || die "Network bridge '$BRIDGE' does not exist. Run again with BRIDGE=name in front."
if [ "$IP" != dhcp ]; then
  [[ "$IP" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+/[0-9]+$ ]] || die "IP must be 'dhcp' or look like 192.168.1.50/24."
  [ -n "$GATEWAY" ] || die "A fixed IP also needs GATEWAY=... (your router's address)."
fi

[ -n "$CTID" ] || CTID=$(pvesh get /cluster/nextid)
pct status "$CTID" >/dev/null 2>&1 && die "Container $CTID already exists. Run again with CTID=another-number in front."

say "Finding the Debian 12 template"
pveam update >/dev/null
TEMPLATE=$(pveam available --section system | awk '{ print $2 }' | grep -E '^debian-12-standard_.*_amd64\.tar\.(zst|gz|xz)$' | sort -V | tail -1)
[ -n "$TEMPLATE" ] || die "No Debian 12 template is offered by this Proxmox host."
if ! pveam list "$TEMPLATE_STORAGE" | grep -q "$TEMPLATE"; then
  say "Downloading $TEMPLATE"
  pveam download "$TEMPLATE_STORAGE" "$TEMPLATE" >/dev/null
fi

NET="name=eth0,bridge=$BRIDGE,ip=$IP"
[ "$IP" = dhcp ] || NET="$NET,gw=$GATEWAY"

say "Creating container $CTID ($CORES cores, $MEMORY_MB MB RAM, $DISK_GB GB disk on $STORAGE)"
pct create "$CTID" "$TEMPLATE_STORAGE:vztmpl/$TEMPLATE" \
  --hostname "$CT_NAME" \
  --description "Accumax Support Desk (ticketing for remote support)" \
  --ostype debian \
  --unprivileged 1 \
  --features nesting=1 \
  --cores "$CORES" \
  --memory "$MEMORY_MB" \
  --swap "$SWAP_MB" \
  --rootfs "$STORAGE:$DISK_GB" \
  --net0 "$NET" \
  --onboot 1 \
  --timezone Asia/Kuala_Lumpur

say "Starting the container"
pct start "$CTID"

say "Waiting for the network"
online=0
for _ in $(seq 1 60); do
  if pct exec "$CTID" -- bash -c 'getent hosts deb.debian.org >/dev/null 2>&1'; then online=1; break; fi
  sleep 2
done
CT_IP=$(pct exec "$CTID" -- hostname -I 2>/dev/null | awk '{ print $1 }')
[ "$online" = 1 ] || die "Container $CTID is running but cannot reach the internet (address: ${CT_IP:-none}). Check the bridge, IP and gateway, then install with: pct enter $CTID"

if [ "$INSTALL_APP" != yes ]; then
  echo
  echo "Container $CTID is ready at ${CT_IP}. Open a shell in it with: pct enter $CTID"
  exit 0
fi

say "Installing Accumax Support Desk inside the container (a few minutes)"
pct exec "$CTID" -- bash -c "apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq curl ca-certificates >/dev/null && curl -fsSL '$INSTALL_URL' | bash"

echo
echo " Container number: $CTID   (shell: pct enter $CTID)"
if [ "$IP" = dhcp ]; then
  echo " The address above came from DHCP and can change. Reserve it in your router,"
  echo " or set a fixed one in Proxmox: container $CTID -> Network -> eth0."
fi
