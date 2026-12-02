# Minute Man

Ready at a minute's notice. A web app and Android/iOS app (shared code, installable, works offline) that helps people vote and stay involved in civic life all year, with an America First focus.

**Download (Android):** [minute-man-debug.apk](https://github.com/maxiomattic/minute-man/releases/download/v0.1.0-debug/minute-man-debug.apk), a debug build for testing ([release page](https://github.com/maxiomattic/minute-man/releases/tag/v0.1.0-debug)). Android will ask you to allow installing from unknown sources.

Minute Man is free, open-source software under the MIT License (see `LICENSE`). It isn't run by or affiliated with any party, campaign or candidate. Its picks always come from the same fixed sources, so users can't swap them; anyone who wants different sources can fork it.

- **Fixed sources, one endorser**: every pick is Minute Man's. Every candidate race gets one, filled in this order: America First Insight's endorsement; then Donald Trump's; then the only Republican running; then the only candidate (uncontested); with several Republicans, an incumbent Republican, otherwise the first listed; with no Republican, Libertarian, then Constitution and other right-of-center parties, then independents and no party, then other parties, and a Democrat only when nothing else is running; in a nonpartisan race, the incumbent if known, otherwise the first listed. Ballot measures get no pick. Picks are never labelled by source.
- **Endorsements browser**: every 2026 general-election endorsement from both sources, by state, with AFI's own write-ups and source links.
- **Sample ballot** of Minute Man's picks, in two views: **Ballot**, a plain list of each race's pick to read in the booth, and **See why**, which gives the reason for each pick: AFI's write-up where one exists (credited "Write-up: America First Insight" with a source link), otherwise a short, true line from Minute Man such as "The Republican candidate in this race." The picks can't be edited in the app; you vote however you choose, and Minute Man never knows how.
- **Election-day guide**: a cheat sheet, step-by-step instructions and polling places. It works offline once loaded.
- **Registration help**: eligibility checks, deadlines and a guided flow. ID details stay on your device (IndexedDB) and are never uploaded.
- **Three tabs**:
  - **Today**: your next step, your path, tasks, daily quests, events near you, streak. Group members can host events with a check-in code.
  - **Feed**: an endless feed of what people are getting done, ranked by impact and how close it is to you (see below), with a county "muster" total at the top and cheers. Write your own update (text and one photo) at the top, or add a note and photo to something you did.
  - **Leaderboard**: your place in your precinct, districts, county, state and nationwide, plus friends and groups; filters for this week, 30 days and all time; your numbers, an 8-week chart and honors (14 badges).
- **The Ladder**: 8 ranks earned by doing each step of political engagement in order, with a skill tree and short trainings before the in-person steps. The ranks are Continental Army ranks: Private (joined), Corporal (registered, with a plan), Sergeant (voted), Ensign (spreads the word), Lieutenant (goes to local meetings), Captain (works for campaigns), Major (organizes a neighborhood) and Colonel (leads a precinct). The DB stores only the level number, so rank names can change without a migration.
- **Invites**: everyone has an invite link and earns a bonus each time a recruit reaches a new rank.

### Feed ranking

`rankedFeed()` in `src/engine/community.js`. Score = impact × closeness × freshness:
- **Impact**: log2(2 + points), ×1.4 if verified by a check-in code, ×1.3 for a rank-up, +15% per cheer (up to 10). A written post earns no points and counts as 3 (a small unverified action, below any verified work); a photo adds 10% on a post, 15% on an activity.
- **Closeness**: same precinct 3, shared district 2.2, county 1.6, state 1.25, elsewhere 1; friends and group-mates ×1.5.
- **Freshness**: halves every 3 days; last 30 days only.
- **Variety**: each further item from the same person is worth 0.6× the one before.

### Who sees what

- Everyone is on the feed and leaderboards, with their rank. This isn't a setting; anyone who doesn't want it can delete their account.
- Strangers see first name, last initial and town. Friends and group-mates see the full name.
- Whether someone voted, and their plan, show only to friends and group-mates.
- Posts, notes and photos people add reach the same people as their activity, and friends and group-mates always. No points for them. Photos are shrunk and re-encoded on the phone (dropping EXIF and GPS), checked and stripped again on the server, and served at unguessable URLs. Reporting a post hides it for you and flags it for review; deleting a post or your account deletes its photos.
- Area totals appear only when at least 3 people are active there.
- Nobody, including the app, knows how anyone voted.

## Legal design

These choices are built in on purpose. Have an election lawyer review before a public launch.

- **No vote-choice verification or rewards.** The app never asks for, stores or rewards *how* anyone voted. Rewarding vote choice is a problem under federal and state vote-buying laws and ballot-photo bans, and it opens people up to pressure from others.
- **Points can't be exchanged for anything.** Under 52 U.S.C. § 10307(c), even rewarding someone *for voting at all* is illegal in federal elections if the reward has value. Points are honorific only. Never add a store, prizes or perks tied to points.
- **"I voted" is self-reported.** No proof is needed, and it only records turnout.
- **Wins** count contests where a candidate on the sample ballot won. Everyone gets the same points whether or not they voted, and however they voted.
- **Endorsements** are public statements, like a yard sign, and are never tied to a ballot.
- **Before launch:** charge campaigns and PACs the same normal rate, or free service may count as an illegal in-kind corporate contribution. Any texting or dialing tool must follow the TCPA. Social media actions are for real accounts only, with no sockpuppets or automated posting.

## Run

Live (v2): https://minute-man.careride.workers.dev, preview (Nov 3, 2026 ballot, clock on Oct 20, 2026): https://minute-man-preview.careride.workers.dev. The v1 worker (https://cvas.careride.workers.dev) is no longer deployed from this branch.

```
npm start                    # local dev server, http://127.0.0.1:8787, demo data seeded on first run
npm test                     # unit and API tests (node:test)
scripts/e2e.sh               # end-to-end tests: Playwright, Chromium at phone size (390x844)
npm run build                # web/ -> www/ (one inlined index.html, sw.js, version.json, ota/<version>.zip)
scripts/release.sh           # test, build and deploy production; prints the live version
scripts/release.sh --preview # test, build and deploy the preview worker
scripts/release.sh --branch  # deploy this git branch to its own URL (see below)
scripts/android.sh           # build the Android app from www/, install it on the connected phone and launch it
```

Versions are `2.0.<commit count>`, so commit before releasing. The admin token for both workers is in `~/.config/minute-man/admin-token` (`GET /api/admin/devices` with `Authorization: Bearer <token>` lists what each install runs).

See `MOBILE.md` for Android and iOS details.

### Trying a change before it ships

`scripts/release.sh --branch` deploys the current git branch as a Cloudflare Worker Preview at `https://<branch>-minute-man.careride.workers.dev` (`--branch NAME` picks another name). Each preview has its own database, so trying things there never touches production. It runs with the preview worker's data and clock (Nov 3, 2026 ballot, Oct 20, 2026) and shows the details of server errors. The admin token works there too (it's in the previews' base config). Previews stay until deleted: `scripts/release.sh --branch-delete [NAME]`. A secret changed on a preview applies from its next deploy.

### Tests

- `npm test`: server and rules tests, including error reporting (`test/errors.test.js`) and retried writes (`test/idempotency.test.js`).
- `scripts/e2e.sh`: Playwright against a local server (`e2e/server.sh`: fresh build, fresh database, Benton County data, fixed addresses instead of the Census geocoder, sign-in codes shown on screen, clock pinned to Jan 25, 2027). Specs are `e2e/*.spec.js`; `e2e/net.js` has the offline, slow-3G and flaky-network helpers. Reference screenshots live in `e2e/__screenshots__/`; accept intended changes with `scripts/e2e.sh --update-snapshots`. On NixOS the browsers come from `nixpkgs#playwright-driver.browsers`, which must be the same version as `@playwright/test` in package.json (pinned exactly). A failed run leaves a trace in `test-results/` (`npx playwright show-trace <zip>`).
- Production and preview releases run both first and stop if either fails (`SKIP_TESTS=1` skips them in an emergency).
- GitHub Actions (`.github/workflows/ci.yml`) runs both on every push to master and every pull request. `iOS build` (`ios.yml`) is run by hand from the Actions tab: it builds an unsigned simulator app on a Mac runner to prove the iOS project compiles.

### Errors

The app reports its own errors (uncaught errors, rejected promises, failed API calls), batched and queued while offline, to `POST /api/v2/errors`; the server records its exceptions too. Errors are grouped by kind, message and code location, so one bug is one row with a count. A new kind of error sends a phone alert through Simplepush (5 an hour at most), when the Worker has the `SIMPLEPUSH_TOKEN` secret (production only). With the admin token:

```
GET    /api/admin/errors              # newest first; ?source=client|server
GET    /api/admin/errors/<fp>         # one error's latest events (stack, version, device)
DELETE /api/admin/errors/<fp>         # mark it fixed; it alerts again if it comes back
```

### Retried writes

Writes the app sends carry an `Idempotency-Key` header. The server applies each key once and gives a retry the stored answer, so a write that reached the server but whose answer was lost on a bad connection is never applied twice (`src/app.js`, table `idempotency`, kept a week).

Environment variables: `PORT`, `HOST`, `CVAS_FAKE_GEOCODE=1` (fixed test addresses, no Census calls), `CVAS_TEST_CODES=1` (sign-in codes shown on screen), `CVAS_DEBUG=1` (500s include the error), `CVAS_DB` (SQLite path, default `data/cvas.db`), `CVAS_ADMIN_TOKEN` (turns on the election-data ingestion endpoints), `CVAS_SEED=1` (re-seed), `CVAS_ZONE` (calendar zone, default America/Chicago), `CVAS_DEMO_DATE` (default `2026-10-01`; set it empty to run on the real date). The Worker sets the same two in `wrangler.jsonc`.

### Showcase: Waxahachie, Texas, on Oct 1, 2026

The app runs as if today were Oct 1, 2026 (the time of day is real). Server and browser share the clock through `GET /api/clock` and `public/clock.js`. The sample voter lives in Waxahachie (Ellis County: TX-6, State Senate 2, State House 10) and sees the real Nov 3 general-election ballot.

Real data:
- America First Insight's endorsements, from their public feed (`data.americafirstinsight.com/Endorsements/data/endorsements.json`).
- Donald Trump's 2026 endorsements and the Texas candidate lists, from Ballotpedia.
- Texas deadlines and rules from votetexas.gov. No polling places are made up; the vote flow links to the Ellis County elections page.

Refresh it with `python3 scripts/fetch_sources.py` then `python3 scripts/build_data.py`, which write `data/sources/` and `src/data/`. Neither source is affiliated with Minute Man, and the app says so. A race with no endorsement from either source is left blank.

Made up: the sample voters and the 19 neighbors on the feed and leaderboards, the Ellis County Block Walkers group and its events. Demo logins all use the password `demo-password`:
- `demo@example.org`: a voter
- `org1@example.org`: runs the Block Walkers group and its events

## Architecture

One request handler (`createApp(db)` in `src/app.js`, Fetch API) runs in two places: Node (`src/server.js`, `node:sqlite`) for local work, and a Cloudflare Worker (`src/worker.js`) that forwards `/api/*` to a single SQLite-backed Durable Object and serves `public/` as static assets. The frontend is plain JavaScript ES modules with no build step; the same `public/` folder is the web app and the Capacitor app (which calls the Cloudflare API).

**v2 build and updates.** The app's source is `web/`; `scripts/build.mjs` bundles and minifies `web/app.js` and `web/styles.css` with esbuild and inlines both into `www/index.html`, so the first load is one request. `www/` is the Worker's assets and the Capacitor `webDir`. The web app updates through `web/sw.js` (cache-first shell, versioned cache, new version used on the next open, never a reload mid-session). The phone app updates through a self-hosted Capgo live update (`@capgo/capacitor-updater`): it POSTs `/api/ota/check`, the Worker answers from `www/version.json` with `www/ota/<version>.zip` and its SHA-256, the plugin downloads in the background and switches when the app is backgrounded. The APK's versionName is the build version it shipped with.

**v2 sign-in** (`src/auth.js`). No passwords. The app looks up your address and shows your election before any account exists (`POST /api/v2/lookup`, nothing stored), then emails a 6-digit code (`POST /api/v2/code`) and signs you in with it (`POST /api/v2/verify`). Codes last 10 minutes and allow 5 tries, only their hash is stored, and the answer is the same whether or not the email has an account. Rate limits: one code per email every 30 seconds and 5 an hour, 10 codes per IP an hour. Sessions last a year and renew as they're used; `POST /api/v2/signout` ends this device's session, or every device's with `{"everywhere": true}`. Accounts made silently by older versions must confirm an email and keep their data. On the Worker, mail goes through the Cloudflare Email Service binding `EMAIL` (or Resend with the `RESEND_API_KEY` secret), from `MAIL_FROM`. Locally, `npm start` prints each code to the server log. The token is kept in localStorage and, in the phone app, in Capacitor Preferences.

| File | What |
|---|---|
| `src/schema.js` | Schema |
| `src/db.js` | SQLite adapters for Node and Durable Objects |
| `src/worker.js` | Cloudflare Worker + Durable Object |
| `src/engine/engage.js` | Today screen, quests, streaks, cheers |
| `src/engine/community.js` | Ranked feed, area leaderboards, your standing, area totals |
| `src/app.js` | Router, all API endpoints, election-data import |
| `src/engine/recommend.js` | Pluggable rules for combining recommendations (`register(name, fn)`) |
| `src/engine/recognition.js` | Points table, badges, scorecard |
| `src/engine/ladder.js` | The Ladder and skill tree: steps, unlocks, trainings, coaching, rank and recruit bonuses, invite codes |
| `src/rules.js` | Per-jurisdiction rules (inherited from parent areas) and eligibility |
| `src/seed.js` | Showcase data: Texas ballot, sources, sample voters and events |
| `src/sources.js` | The two fixed endorsement sources |
| `src/time.js`, `public/clock.js` | Local calendar days and the demo clock |
| `public/` | The app: `app.js` (shell, router), `core.js` (helpers), `views/*.js` (screens), `styles.css`, `sw.js` (offline) |
| `android/`, `ios/` | Capacitor native projects |

### Election-data ingestion

`POST /api/admin/ingest` with `Authorization: Bearer $CVAS_ADMIN_TOKEN` and a JSON body of `{jurisdictions, pollingPlaces, elections:[{…, contests:[{…, choices}]}]}`. It updates existing records and adds new ones. See `demoData()` in `src/seed.js` for the format. Official results go to `POST /api/admin/results` as `[{contestId, winnerIds}]`.

### Extension points

- Activity types and point values: `ACTIVITY` in `recognition.js`.
- Badges: `scorecard()`.
- Jurisdiction rules: JSON in `jurisdictions.rules`.
- Direct electronic ballot submission is not built. Add it only where it's legally allowed.
