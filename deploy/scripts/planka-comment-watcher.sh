#!/bin/bash
set -euo pipefail
export NODE_PATH=/var/www/planka/node_modules
export NTFY_TOPIC=wekan-sam-digest-2026-1991
export TZ_NAME=Asia/Kolkata
while true; do
  /usr/bin/node /usr/local/bin/planka-comment-notify.js || echo "notify run failed at $(date -Is)" >&2
  sleep 30
done
