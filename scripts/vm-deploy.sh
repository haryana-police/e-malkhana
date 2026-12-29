#!/usr/bin/env bash
# e-Malkhana — Safe VM manual deployment script
# Triggered by POST /api/admin/deploy when running in VM mode (or manually via SSH).
#
# Optional env vars:
#   DEPLOY_BRANCH       Git branch to pull (default: main)
#   PM2_APP_NAME        PM2 process name to reload/restart (e.g. e-malkhana)
#   SYSTEMD_SERVICE     systemd service name to restart (e.g. e-malkhana.service)
#   DEPLOY_RESTART_CMD  Custom restart command if not using PM2 or systemd
#   DEPLOY_LOG_FILE     Log path (default: <repo>/server/deploy.log)

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
BRANCH="${DEPLOY_BRANCH:-main}"
LOG_FILE="${DEPLOY_LOG_FILE:-$REPO_ROOT/server/deploy.log}"

mkdir -p "$(dirname "$LOG_FILE")"
exec >> "$LOG_FILE" 2>&1

echo ""
echo "=================================================="
echo "[$(date '+%Y-%m-%d %H:%M:%S %Z')] Deploy started (branch: $BRANCH)"
echo "=================================================="

cd "$REPO_ROOT"

if [ ! -d ".git" ]; then
  echo "ERROR: .git directory not found at $REPO_ROOT"
  exit 1
fi

OLD_HEAD="$(git rev-parse --short HEAD 2>/dev/null || echo 'unknown')"
OLD_SRV_LOCK="$(sha256sum server/package-lock.json 2>/dev/null | awk '{print $1}' || true)"
OLD_CLI_LOCK="$(sha256sum client/package-lock.json 2>/dev/null | awk '{print $1}' || true)"

echo "→ Fetching origin/$BRANCH..."
git fetch origin "$BRANCH"

echo "→ Pulling latest commits (--ff-only)..."
git pull --ff-only origin "$BRANCH"

NEW_HEAD="$(git rev-parse --short HEAD 2>/dev/null || echo 'unknown')"
echo "→ Updated: $OLD_HEAD -> $NEW_HEAD"

NEW_SRV_LOCK="$(sha256sum server/package-lock.json 2>/dev/null | awk '{print $1}' || true)"
if [ "$OLD_SRV_LOCK" != "$NEW_SRV_LOCK" ] || [ ! -d "server/node_modules" ]; then
  echo "→ Installing server dependencies..."
  npm --prefix server install --omit=dev
else
  echo "→ Server dependencies unchanged, skipping install."
fi

NEW_CLI_LOCK="$(sha256sum client/package-lock.json 2>/dev/null | awk '{print $1}' || true)"
if [ "$OLD_CLI_LOCK" != "$NEW_CLI_LOCK" ] || [ ! -d "client/node_modules" ]; then
  echo "→ Installing client dependencies..."
  npm --prefix client install --include=dev
else
  echo "→ Client dependencies unchanged, skipping install."
fi

echo "→ Building client (dist)..."
npm --prefix client run build

echo "→ Restarting server..."
if [ -n "${DEPLOY_RESTART_CMD:-}" ]; then
  echo "   Running custom restart command: $DEPLOY_RESTART_CMD"
  bash -lc "$DEPLOY_RESTART_CMD"
elif [ -n "${PM2_APP_NAME:-}" ] && command -v pm2 >/dev/null 2>&1; then
  echo "   Reloading PM2 app: $PM2_APP_NAME"
  pm2 reload "$PM2_APP_NAME" || pm2 restart "$PM2_APP_NAME"
elif [ -n "${SYSTEMD_SERVICE:-}" ] && command -v systemctl >/dev/null 2>&1; then
  echo "   Restarting systemd service: $SYSTEMD_SERVICE"
  sudo -n systemctl restart "$SYSTEMD_SERVICE"
elif command -v pm2 >/dev/null 2>&1; then
  if pm2 describe e-malkhana >/dev/null 2>&1; then
    echo "   Reloading PM2 app: e-malkhana"
    pm2 reload e-malkhana || pm2 restart e-malkhana
  else
    echo "   WARNING: PM2 installed, but 'e-malkhana' not found. Set PM2_APP_NAME to auto-restart."
  fi
else
  echo "   WARNING: No PM2/systemd/DEPLOY_RESTART_CMD detected. Build complete; restart the server manually."
fi

echo "[$(date '+%Y-%m-%d %H:%M:%S %Z')] Deploy finished successfully ($NEW_HEAD)"
