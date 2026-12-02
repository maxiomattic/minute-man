#!/usr/bin/env bash
# End-to-end tests (Playwright, Chromium at phone size). Arguments go to `playwright test`:
#   scripts/e2e.sh                       everything
#   scripts/e2e.sh e2e/offline.spec.js   one file
#   scripts/e2e.sh --update-snapshots    accept new reference screenshots
# On NixOS the browsers come from nixpkgs (playwright-driver.browsers, same version as
# @playwright/test in package.json); elsewhere `npx playwright install chromium` provides them.
set -euo pipefail
cd "$(dirname "$0")/.."
[[ -d node_modules/@playwright/test ]] || npm ci
if [[ -z "${PLAYWRIGHT_BROWSERS_PATH:-}" && -e /etc/NIXOS ]]; then
  PLAYWRIGHT_BROWSERS_PATH=$(nix build --no-link --print-out-paths nixpkgs#playwright-driver.browsers)
  export PLAYWRIGHT_BROWSERS_PATH PLAYWRIGHT_SKIP_VALIDATE_HOST_REQUIREMENTS=true
fi
# A free port, so several checkouts can run the suite at once.
export E2E_PORT=${E2E_PORT:-$(node -e 's=require("net").createServer().listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close()})')}
exec npx playwright test "$@"
