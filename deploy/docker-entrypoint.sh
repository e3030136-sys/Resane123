#!/bin/sh
# Container entrypoint: apply environment-specific configuration, then start the server.
set -eu

if [ -z "${ADMIN_TOKEN:-}" ]; then
  echo "[entrypoint] ADMIN_TOKEN is empty: the /api/requests listing stays disabled (form submission still works)."
fi

node /app/server/runtime.mjs

exec node /app/server/index.mjs
