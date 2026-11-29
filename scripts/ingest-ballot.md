# Loading a new ballot and BCRP's picks

How a new election's ballot and the Benton County Republican Party's picks get into production
(for example the Feb 9, 2027 special, once its measures are certified).

## When

- Feb 9, 2027 special: districts must pass their resolutions by **Dec 11, 2026**. The county posts
  the measure list after that, and the local voters' pamphlet comes out in January.
- The election row (`wa-benton-2027-02`) is already in `WA_ELECTIONS` in `src/seed-wa.js`. Only the
  contests and picks need loading.

## 1. Write the ballot file

Copy the shape of `src/data/ballot-wa-benton-2026.json` to `src/data/ballot-wa-benton-2027-02.json`:

- `election`: `id`, `name`, `kind`, `date`, `registrationDeadline`, `ballotsOut`, `jurisdictionId`
  (`wa-benton` for a county special).
- `sources`: where each fact came from (the pamphlet, the auditor's measure list), with URLs.
- `contests`, in ballot order: `id`, `race` (a stable key, such as `RICHLAND-SD-PROP-1`), `title`,
  `kind` (`candidate` or `measure`), `description` (the ballot title, word for word), `scope` (the
  jurisdiction it's on: `wa`, `wa-benton` or `wa-benton-ld8|14|15|16`), `choices` (`id`, `label`, `party`).
  Use `Yes` and `No` as the labels for a measure. For a candidate, store the "(Prefers X Party)" text
  as `party`, such as `Republican`.

Limitation: matching works by state, county, congressional district and legislative district only
(`src/geocode.js`). A city or school-district measure (Richland School District, West Richland) needs a
new match key before it can be scoped to only the voters who have it. Until then it can't be loaded
without showing it to the whole county.

## 2. Add BCRP's picks

Check bcrpwa.com for positions on the special. The sitemap is `https://bcrpwa.com/post-sitemap.xml`,
and the pages to watch are `/election-2026/` and any new "Endorsement Alert" or "Vote Yes/No" posts.
Add one row per position to `src/data/endorsements-wa.json`:

```json
{ "source": "bcrp", "state": "WA", "election": "wa-benton-2027-02", "race": "RICHLAND-SD-PROP-1",
  "candidate": "No", "party": "", "status": "", "note": "<their words>", "url": "<the post>",
  "raceLabel": "Richland School District Proposition 1" }
```

Only add positions BCRP actually published, and always include the link. A measure with no position
gets no pick. A candidate race with no endorsement gets Minute Man's fill-in (`fallbackPick`).

## 3. Build the request body and post it

`ballotPayload()` in `src/seed-wa.js` turns the two files into one `POST /api/admin/ingest` body
(`elections` with contests, plus `recommendations`). Run from the repo root:

```sh
node -e "
import('./src/seed-wa.js').then(async (m) => {
  const fs = await import('node:fs');
  const ballot = JSON.parse(fs.readFileSync('src/data/ballot-wa-benton-2027-02.json', 'utf8'));
  const picks = JSON.parse(fs.readFileSync('src/data/endorsements-wa.json', 'utf8'));
  fs.writeFileSync('/tmp/ingest.json', JSON.stringify(m.ballotPayload(ballot, picks)));
})"
curl -sS -X POST https://minute-man.careride.workers.dev/api/admin/ingest \
  -H "authorization: Bearer $(cat ~/.config/minute-man/admin-token)" \
  -H 'content-type: application/json' --data @/tmp/ingest.json
```

The response gives counts, such as `{"ok":true,"contests":3,"choices":6,"recommendations":2,"skipped":[]}`.
`skipped` lists every pick that matched nobody on the ballot. Fix the name or race key and post again.
Posting again is safe: rows are upserted, and each pick replaces that source's earlier pick in the same contest.

Try it on the preview worker first (`minute-man-preview`, same path and token setup), then on production.
To keep the ballot after a redeploy, also load it in `seedWa()` the way `wa2026Payload()` is loaded,
and add a test like `test/v2-ballot.test.js`.
