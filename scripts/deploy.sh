#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."

npm ci
npx wrangler types --strict-vars=false
npm run check
npx wrangler r2 bucket info neuronpool-files >/dev/null 2>&1 || npx wrangler r2 bucket create neuronpool-files
npx wrangler d1 migrations apply neuronpool-db --remote
npx wrangler deploy

APP_URL="${APP_URL:-https://neuronpool.org}"
curl -fsS "$APP_URL/health"
echo
