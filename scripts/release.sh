#!/usr/bin/env bash
# Build www/ and deploy Minute Man v2.
#   scripts/release.sh            production: https://minute-man.careride.workers.dev
#   scripts/release.sh --preview  preview:    https://minute-man-preview.careride.workers.dev
# The version is 2.0.<commit count>, so commit before releasing: phones only take a bundle whose
# version is newer than the one they run. VERSION=2.0.x overrides it.
set -euo pipefail
cd "$(dirname "$0")/.."

env=""; host=minute-man
if [[ "${1:-}" == "--preview" ]]; then env=preview; host=minute-man-preview; fi

[[ -d node_modules/esbuild ]] || npm ci
if [[ -n "$(git status --porcelain -- web src)" ]]; then
  echo "warning: web/ or src/ has uncommitted changes; they ship under the current version number" >&2
fi

node scripts/build.mjs
npx wrangler deploy --env="$env"

url="https://$host.careride.workers.dev"
live=$(curl -fsS --retry 3 "$url/version.json?t=$(date +%s)" | node -pe 'JSON.parse(require("fs").readFileSync(0)).version')
echo "Deployed $(node -pe 'require("./www/version.json").version') to $url (live: $live)"
