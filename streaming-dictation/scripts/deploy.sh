#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SD_DIR="$(dirname "$SCRIPT_DIR")"
BACKEND_DIR="$SD_DIR/backend"
FRONTEND_DIR="$SD_DIR/frontend"
SERVICE_NAME="streaming-dictation"
# Secrets live outside the repository tree (audit finding 11), owner-only, so no git operation can publish them.
# Override with ENV_FILE=... for a non-production host.
ENV_FILE="${ENV_FILE:-/root/.config/voicenotebot/streaming-dictation.env}"

cd "$BACKEND_DIR"

if [ ! -f "$ENV_FILE" ]; then
  echo "ERROR: environment file not found at $ENV_FILE"
  echo "The service reads its secrets from outside the repository tree. Create it owner-only from the example:"
  echo "  install -d -m 0700 /root/.config/voicenotebot"
  echo "  install -m 0600 $BACKEND_DIR/.env.example $ENV_FILE"
  echo "  \$EDITOR $ENV_FILE   # fill in SESSION_SECRET, PASSWORD_HASH, API keys"
  exit 1
fi

echo "Installing backend dependencies (locked)..."
npm ci --production=false

echo "Building TypeScript backend..."
npm run build

echo "Installing frontend dependencies (locked)..."
cd "$FRONTEND_DIR"
npm ci --production=false

echo "Building frontend..."
npm run build

cd "$BACKEND_DIR"

echo "Restarting $SERVICE_NAME service..."
systemctl restart "$SERVICE_NAME"

sleep 2

echo ""
echo "Service status:"
systemctl status "$SERVICE_NAME" --no-pager || true
echo ""
echo "Recent logs:"
journalctl -u "$SERVICE_NAME" -n 20 --no-pager
