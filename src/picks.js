// Loading a source's published picks onto contests already in the database.
// Used by the seeds and by POST /api/admin/ingest ({ recommendations: [...] }).
import { SOURCES } from './sources.js';

const lastName = (s) => s.replace(/,? (Jr\.?|Sr\.?|II|III|IV)$/i, '').trim().split(/\s+/).pop().toLowerCase();
const firstName = (s) => s.replace(/^Dr\.\s*/i, '').trim().split(/\s+/)[0].toLowerCase();
const sameFirst = (a, b) => a === b || a.startsWith(b) || b.startsWith(a) || (a[0] === b[0] && Math.min(a.length, b.length) <= 3);

/** The choice in `choices` that an endorsement of `candidate` refers to, if any. */
export function matchChoice(choices, candidate) {
  // Measures: the pick is the answer itself ("Yes" / "No").
  const exact = choices.find((c) => c.label.toLowerCase() === String(candidate).trim().toLowerCase());
  if (exact) return exact;
  const ln = lastName(candidate);
  const fn = firstName(candidate);
  const hits = choices.filter((c) => lastName(c.label) === ln);
  return hits.length === 1 ? hits[0] : hits.find((c) => sameFirst(firstName(c.label), fn)) || null;
}

/** Leader id for a source key ('bcrp', 'afi', 'trump'), once loadSources has created it. */
export function sourceLeaderId(db, key) {
  const s = SOURCES.find((x) => x.key === key);
  return s ? db.prepare('SELECT l.id FROM leaders l JOIN users u ON u.id=l.owner_id WHERE u.email=?').get(s.email)?.id ?? null : null;
}

/**
 * Store source picks. Each item: { source, contestId, candidate | choiceIds, note? }.
 * A pick that names nobody on the ballot is skipped (never guessed) and reported back.
 * `replace: true` (default) clears that source's other picks in the contests it touches first.
 */
export function applyPicks(db, picks, { replace = true } = {}) {
  const out = { recommendations: 0, skipped: [] };
  const touched = new Set();
  for (const p of picks || []) {
    const leader = sourceLeaderId(db, p.source);
    const choices = db.prepare('SELECT id, label FROM choices WHERE contest_id=?').all(p.contestId);
    const ids = p.choiceIds?.length
      ? p.choiceIds.filter((id) => choices.some((c) => c.id === id))
      : [matchChoice(choices, p.candidate || '')?.id].filter(Boolean);
    if (!leader || !ids.length) { out.skipped.push({ source: p.source, contestId: p.contestId, candidate: p.candidate || null }); continue; }
    if (replace && !touched.has(`${leader}:${p.contestId}`)) {
      db.prepare('DELETE FROM recommendations WHERE leader_id=? AND contest_id=?').run(leader, p.contestId);
      touched.add(`${leader}:${p.contestId}`);
    }
    db.prepare(`INSERT INTO recommendations (leader_id, contest_id, choice_ids, note) VALUES (?,?,?,?)
      ON CONFLICT(leader_id, contest_id) DO UPDATE SET choice_ids=excluded.choice_ids, note=excluded.note, updated_at=datetime('now')`)
      .run(leader, p.contestId, JSON.stringify(ids), p.note || null);
    out.recommendations++;
  }
  return out;
}
