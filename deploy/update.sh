#!/usr/bin/env bash
# Updates Accumax Support Desk to the latest version. Run as root inside the container.
# Takes a database backup first; the data and settings are kept.
set -euo pipefail

NAME=accumax-support-desk
APP_DIR=/opt/$NAME
[ "$(id -u)" -eq 0 ] || { echo "Run this as root." >&2; exit 1; }

echo "==> Backing up the database"
runuser -u postgres -- /usr/local/bin/$NAME-backup

echo "==> Fetching the latest version"
BRANCH=$(git -C "$APP_DIR" rev-parse --abbrev-ref HEAD)
BEFORE=$(git -C "$APP_DIR" rev-parse --short HEAD)
git -C "$APP_DIR" fetch --quiet origin "$BRANCH"
git -C "$APP_DIR" checkout --quiet -B "$BRANCH" FETCH_HEAD
(cd "$APP_DIR" && npm ci --omit=dev --no-audit --no-fund --silent)

echo "==> Restarting"
systemctl restart $NAME
PORT=$(grep -E '^PORT=' /etc/$NAME/env | cut -d= -f2)
for _ in $(seq 1 30); do
  [ "$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$PORT/api/auth/me" || true)" = 401 ] && {
    echo "Updated: $BEFORE -> $(git -C "$APP_DIR" rev-parse --short HEAD). The app is running."; exit 0; }
  sleep 1
done
echo "The app did not come back. See: journalctl -u $NAME -n 50" >&2
exit 1
