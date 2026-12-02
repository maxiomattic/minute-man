#!/usr/bin/env bash
# Build www/ and deploy Minute Man v2.
#   scripts/release.sh            production: https://minute-man.careride.workers.dev
#   scripts/release.sh --preview  preview:    https://minute-man-preview.careride.workers.dev
#   scripts/release.sh --branch   this git branch's own preview: https://<branch>-minute-man.careride.workers.dev
#                                 (its own database; prod is untouched). --branch NAME picks the name.
#   scripts/release.sh --branch-delete [NAME]   remove a branch preview and its data
# Production and preview run the tests and the end-to-end suite first and stop if anything fails
# (SKIP_TESTS=1 skips them; branch previews skip them by default, RUN_TESTS=1 runs them).
# The version is 2.0.<commit count>, so commit before releasing: phones only take a bundle whose
# version is newer than the one they run. VERSION=2.0.x overrides it.
set -euo pipefail
cd "$(dirname "$0")/.."

mode=prod; env=""; host=minute-man; name=""
case "${1:-}" in
  --preview) mode=preview; env=preview; host=minute-man-preview ;;
  --branch|--branch-delete)
    mode=${1#--}
    name=${2:-$(git rev-parse --abbrev-ref HEAD)}
    # A DNS label: lowercase letters, digits and dashes.
    name=$(printf %s "$name" | tr '[:upper:]' '[:lower:]' | sed -E 's/[^a-z0-9]+/-/g; s/^-+|-+$//g' | cut -c1-40)
    [[ -n "$name" && "$name" != "head" ]] || { echo "error: no branch name; pass one: --branch NAME" >&2; exit 1; } ;;
  "") ;;
  *) echo "usage: scripts/release.sh [--preview | --branch [NAME] | --branch-delete [NAME]]" >&2; exit 2 ;;
esac

[[ -d node_modules/esbuild ]] || npm ci

if [[ $mode == branch-delete ]]; then
  npx wrangler preview delete --name "$name" --skip-confirmation
  echo "Deleted branch preview $name"; exit 0
fi

if [[ -n "$(git status --porcelain -- web src)" ]]; then
  echo "warning: web/ or src/ has uncommitted changes; they ship under the current version number" >&2
fi

run_tests=1
[[ $mode == branch ]] && run_tests=${RUN_TESTS:-0}
[[ -n "${SKIP_TESTS:-}" ]] && run_tests=0
if [[ $run_tests == 1 ]]; then
  echo "Running tests (SKIP_TESTS=1 skips them)..."
  npm test || { echo "error: unit tests failed; not deploying" >&2; exit 1; }
  scripts/e2e.sh || { echo "error: end-to-end tests failed; not deploying" >&2; exit 1; }
fi

node scripts/build.mjs
want=$(node -pe 'require("./www/version.json").version')

if [[ $mode == branch ]]; then
  npx wrangler preview --name "$name" --message "$(git log -1 --format=%s | cut -c1-100)"
  url="https://$name-minute-man.careride.workers.dev"
else
  npx wrangler deploy --env="$env"
  url="https://$host.careride.workers.dev"
fi

for _ in $(seq 1 15); do  # new assets can take a few seconds to reach every edge
  live=$(curl -fsS --retry 3 "$url/version.json?t=$RANDOM$RANDOM" | node -pe 'JSON.parse(require("fs").readFileSync(0)).version' || true)
  [[ "$live" == "$want" ]] && break
  sleep 2
done
echo "Deployed $want to $url (live: $live)"
