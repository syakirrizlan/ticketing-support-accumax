#!/usr/bin/env bash
# Installs Accumax Support Desk inside a Debian 12 / Ubuntu 24.04 container (Proxmox LXC) or VM.
# Run as root inside the container. Safe to run again: it keeps the database and settings.
#
#   bash install.sh
#
# What it sets up:
#   - Node.js and PostgreSQL
#   - the app in /opt/accumax-support-desk, running as its own unprivileged user
#   - a service that starts on boot and restarts if it stops
#   - a nightly database backup in /var/backups/accumax-support-desk (kept 14 days)
set -euo pipefail

REPO_URL="${REPO_URL:-https://github.com/syakirrizlan/ticketing-support-accumax.git}"
BRANCH="${BRANCH:-claude/intelligent-hamilton-cj62fa}"
PORT="${PORT:-80}"

NAME=accumax-support-desk
APP_DIR=/opt/$NAME
ENV_DIR=/etc/$NAME
ENV_FILE=$ENV_DIR/env
BACKUP_DIR=/var/backups/$NAME
APP_USER=supportdesk
DB_NAME=supportdesk
DB_USER=supportdesk

say() { printf '\n==> %s\n' "$*"; }
die() { printf '\nERROR: %s\n' "$*" >&2; exit 1; }

[ "$(id -u)" -eq 0 ] || die "Run this as root (inside the container)."
command -v apt-get >/dev/null || die "This script needs a Debian or Ubuntu container."
export DEBIAN_FRONTEND=noninteractive

say "Installing system packages"
apt-get update -qq
apt-get install -y -qq ca-certificates curl git openssl postgresql >/dev/null

node_major() { command -v node >/dev/null && node -p 'process.versions.node.split(".")[0]' || echo 0; }
if [ "$(node_major)" -lt 20 ]; then
  say "Installing Node.js 22"
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash - >/dev/null
  apt-get install -y -qq nodejs >/dev/null
fi
[ "$(node_major)" -ge 20 ] || die "Node.js 20 or newer could not be installed."

say "Fetching the application"
id "$APP_USER" >/dev/null 2>&1 || useradd --system --home-dir "$APP_DIR" --shell /usr/sbin/nologin "$APP_USER"
if [ -d "$APP_DIR/.git" ]; then
  git -C "$APP_DIR" fetch --quiet origin "$BRANCH"
  git -C "$APP_DIR" checkout --quiet -B "$BRANCH" FETCH_HEAD
else
  git clone --quiet --branch "$BRANCH" --single-branch "$REPO_URL" "$APP_DIR"
fi
git config --system --add safe.directory "$APP_DIR" 2>/dev/null || true
(cd "$APP_DIR" && npm ci --omit=dev --no-audit --no-fund --silent)
chown -R root:root "$APP_DIR"

say "Setting up the database"
systemctl enable --now postgresql >/dev/null 2>&1
for _ in $(seq 1 30); do runuser -u postgres -- psql -Atqc 'SELECT 1' >/dev/null 2>&1 && break; sleep 1; done
as_pg() { runuser -u postgres -- psql -v ON_ERROR_STOP=1 -Atq "$@"; }

FIRST_INSTALL=0
ADMIN_PASSWORD=""
mkdir -p "$ENV_DIR"
chmod 750 "$ENV_DIR"
if [ ! -f "$ENV_FILE" ]; then
  FIRST_INSTALL=1
  DB_PASSWORD=$(openssl rand -hex 24)
  ADMIN_PASSWORD=$(openssl rand -base64 12 | tr '+/' 'xy')
  if [ "$(as_pg -c "SELECT 1 FROM pg_roles WHERE rolname = '$DB_USER'")" = 1 ]; then
    as_pg -c "ALTER ROLE $DB_USER WITH LOGIN PASSWORD '$DB_PASSWORD'"
  else
    as_pg -c "CREATE ROLE $DB_USER WITH LOGIN PASSWORD '$DB_PASSWORD'"
  fi
  [ "$(as_pg -c "SELECT 1 FROM pg_database WHERE datname = '$DB_NAME'")" = 1 ] || as_pg -c "CREATE DATABASE $DB_NAME OWNER $DB_USER"
  umask 077
  cat > "$ENV_FILE" <<EOF
# Settings for Accumax Support Desk. After a change: systemctl restart $NAME
PORT=$PORT
DATABASE_URL=postgres://$DB_USER:$DB_PASSWORD@127.0.0.1:5432/$DB_NAME
MAX_UPLOAD_MB=20
ADMIN_PASSWORD=$ADMIN_PASSWORD
EOF
  umask 022
fi
chown root:"$APP_USER" "$ENV_DIR" "$ENV_FILE"
chmod 640 "$ENV_FILE"
PORT=$(grep -E '^PORT=' "$ENV_FILE" | cut -d= -f2)

say "Installing the service"
cat > /etc/systemd/system/$NAME.service <<EOF
[Unit]
Description=Accumax Support Desk
After=network-online.target postgresql.service
Wants=network-online.target

[Service]
User=$APP_USER
WorkingDirectory=$APP_DIR
EnvironmentFile=$ENV_FILE
ExecStart=$(command -v node) server.js
Restart=always
RestartSec=3
# Lets the unprivileged user listen on port 80.
AmbientCapabilities=CAP_NET_BIND_SERVICE
NoNewPrivileges=true
ProtectSystem=full
ProtectHome=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
EOF

install -d -m 700 -o postgres -g postgres "$BACKUP_DIR"
cat > /usr/local/bin/$NAME-backup <<EOF
#!/usr/bin/env bash
# Nightly backup of the Accumax Support Desk database. Restore with:
#   gunzip -c FILE.sql.gz | runuser -u postgres -- psql $DB_NAME
set -euo pipefail
file=$BACKUP_DIR/$DB_NAME-\$(date +%Y%m%d-%H%M%S).sql.gz
pg_dump --clean --if-exists $DB_NAME | gzip > "\$file.part"
mv "\$file.part" "\$file"
find $BACKUP_DIR -name '*.sql.gz' -mtime +14 -delete
EOF
chmod 755 /usr/local/bin/$NAME-backup
cat > /etc/systemd/system/$NAME-backup.service <<EOF
[Unit]
Description=Back up the Accumax Support Desk database

[Service]
Type=oneshot
User=postgres
ExecStart=/usr/local/bin/$NAME-backup
EOF
cat > /etc/systemd/system/$NAME-backup.timer <<EOF
[Unit]
Description=Nightly Accumax Support Desk backup

[Timer]
OnCalendar=*-*-* 01:30:00
Persistent=true

[Install]
WantedBy=timers.target
EOF

systemctl daemon-reload
systemctl enable --now $NAME-backup.timer >/dev/null 2>&1
systemctl enable $NAME >/dev/null 2>&1
systemctl restart $NAME

say "Waiting for the app to answer"
ok=0
for _ in $(seq 1 30); do
  code=$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$PORT/api/auth/me" || true)
  if [ "$code" = 401 ]; then ok=1; break; fi
  sleep 1
done
[ "$ok" = 1 ] || die "The app did not start. See the reason with: journalctl -u $NAME -n 50"

# The first admin now exists; its starting password is not needed on disk any more.
[ "$FIRST_INSTALL" = 1 ] && sed -i '/^ADMIN_PASSWORD=/d' "$ENV_FILE"

IP=$(hostname -I 2>/dev/null | awk '{print $1}')
SUFFIX=""; [ "$PORT" = 80 ] || SUFFIX=":$PORT"
echo
echo "------------------------------------------------------------"
echo " Accumax Support Desk is running."
echo
echo "   Open from any PC on the office network:  http://${IP:-<container-ip>}$SUFFIX"
if [ "$FIRST_INSTALL" = 1 ]; then
  echo
  echo "   First sign-in      username: admin"
  echo "                      password: $ADMIN_PASSWORD"
  echo "   Write this down now. It is not shown again. Change it after signing in."
fi
echo
echo "   Update later:   bash $APP_DIR/deploy/update.sh"
echo "   Backups:        $BACKUP_DIR (nightly, kept 14 days)"
echo "   Logs:           journalctl -u $NAME -f"
echo "------------------------------------------------------------"
