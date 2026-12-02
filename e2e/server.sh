#!/usr/bin/env bash
# The server the end-to-end tests run against: a fresh build and a fresh database each run,
# Benton County data, fixed addresses, the clock pinned (E2E_DATE, default Jan 25, 2027: ballots are out).
set -euo pipefail
cd "$(dirname "$0")/.."
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
VERSION=${VERSION:-2.0.0} node scripts/build.mjs > /dev/null
CVAS_REGION=wa CVAS_DB="$dir/e2e.db" CVAS_FAKE_GEOCODE=1 CVAS_TEST_CODES=1 CVAS_DEBUG=1 CVAS_ADMIN_TOKEN=e2e-admin \
  CVAS_DEMO_DATE="${E2E_DATE:-2027-01-25}" PORT="${E2E_PORT:-8790}" exec node src/server.js
