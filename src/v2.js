// Minute Man v2: the minimum voter's flow. Registered -> plan -> voted -> counted.
// Everything the Home screen needs comes back from one call (GET /api/v2/home) so the app is one
// round trip on a bad connection, and the server decides the next step and the reminders, so the
// rules live (and are tested) in one place.
import { jurisdictionChain, rulesFor } from './rules.js';
import { localDay, utcAt } from './time.js';
import { inviteCode } from './engine/ladder.js';
import { SLOTS as PLAN_SLOTS, centerOpens, inPersonProblem } from '../web/plan.js';

export const V2_MIGRATIONS = [
  'ALTER TABLE users ADD COLUMN guest INTEGER NOT NULL DEFAULT 0',
  // When the voter said they'd register ("tonight", "tomorrow"): we remind them at that moment.
  'ALTER TABLE users ADD COLUMN reg_commit TEXT',
  // A voting plan: which day and time of day they'll vote, and how: in person at the voting center
  // (how='in_person', place_id = the center), or the mailed ballot returned by drop box or mail.
  `CREATE TABLE IF NOT EXISTS vote_plans (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    election_id TEXT NOT NULL,
    day TEXT NOT NULL,
    slot TEXT NOT NULL,
    how TEXT NOT NULL,
    place_id INTEGER,
    at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (user_id, election_id)
  )`,
  // Which version each install runs (live updates), so the developer can see who is on what.
  `CREATE TABLE IF NOT EXISTS devices (
    device_id TEXT PRIMARY KEY,
    platform TEXT,
    version TEXT,
    native_version TEXT,
    user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    seen_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`,
];

// Time of day a plan slot means, local time (shared with the app: web/plan.js).
export const SLOTS = PLAN_SLOTS;
const PROOF_MIN = 3; // never show a neighborhood count smaller than this
const addDays = (day, n) => new Date(Date.parse(day + 'T12:00:00Z') + n * 86400000).toISOString().slice(0, 10);
const daysBetween = (a, b) => Math.round((Date.parse(b + 'T12:00:00Z') - Date.parse(a + 'T12:00:00Z')) / 86400000);

/** The next election on this voter's ballot (today counts until it's over). */
export function nextElection(db, user, today = localDay()) {
  if (!user.jurisdiction_id) return null;
  const chain = jurisdictionChain(db, user.jurisdiction_id);
  return db.prepare(
    `SELECT * FROM elections WHERE jurisdiction_id IN (${chain.map(() => '?').join(',')}) AND date >= ? ORDER BY date LIMIT 1`,
  ).get(...chain, today) || null;
}

/** Where things stand for one voter. Pure function of the stored facts; drives step + reminders. */
export function voterState({ user, reg, plan, voted, counted, election, rules, today }) {
  const regStatus = reg?.status || 'unknown'; // unknown | unsure | not_registered | submitted | confirmed
  const e = election && {
    id: election.id, name: election.name, date: election.date,
    regDeadline: election.registration_deadline, // online and mail
    ballotsOut: election.early_voting_start,      // WA: ballots are mailed ~18 days out; voting opens then
    centerOpens: centerOpens(election.date, rules?.voteCenter), // in-person voting at the county voting center
    daysLeft: daysBetween(today, election.date),
  };
  const registered = regStatus === 'confirmed' || regStatus === 'submitted';
  // In-person voters can vote once the voting center opens; everyone else once ballots are out.
  const opens = e && (plan?.how === 'in_person' && e.centerOpens ? e.centerOpens : e.ballotsOut);
  const canVote = e && opens ? today >= opens : !!e;
  let step;
  if (!user.jurisdiction_id) step = 'address';
  else if (regStatus === 'unknown') step = 'reg-ask';
  else if (regStatus === 'unsure') step = 'reg-check';
  else if (regStatus === 'not_registered') step = e && e.regDeadline && today > e.regDeadline ? 'reg-in-person' : 'reg-do';
  else if (!e) step = 'no-election';
  else if (!plan) step = 'plan';
  else if (!voted) step = canVote ? 'vote' : 'wait-ballot';
  else if (!counted) step = 'counted';
  else step = 'done';
  const checklist = {
    registered: regStatus === 'confirmed' ? 'done' : regStatus === 'submitted' ? 'pending' : 'todo',
    plan: plan ? 'done' : 'todo',
    voted: voted ? 'done' : 'todo',
    counted: counted ? 'done' : 'todo',
  };
  return { step, election: e, checklist, registered, canVote, regStatus, rules };
}

/**
 * Reminders the phone should have scheduled right now, worked out from the voter's state.
 * The app cancels and re-schedules all of them each time Home loads, so finishing a step
 * silences its reminders. Times are local wall-clock in the deployment zone, sent as UTC.
 */
export function remindersFor({ state, plan, user, place = null, today, now = new Date() }) {
  const out = [];
  const add = (id, day, hour, minute, title, body) => {
    const at = utcAt(day, hour, minute).replace(' ', 'T') + 'Z';
    if (Date.parse(at) > now.getTime()) out.push({ id, at, title, body });
  };
  const e = state.election;
  const s = state.step;
  if (s === 'reg-do' || s === 'reg-check' || s === 'reg-ask') {
    if (user.reg_commit) add('reg-commit', user.reg_commit.slice(0, 10), Number(user.reg_commit.slice(11, 13) || 19), Number(user.reg_commit.slice(14, 16) || 0),
      'Time to register', "You said you'd do it now. It takes about 5 minutes.");
    if (e?.regDeadline) for (const [d, msg] of [[7, 'One week left'], [3, '3 days left'], [1, 'Last day tomorrow'], [0, 'Last day today']])
      add(`reg-${d}`, addDays(e.regDeadline, -d), d === 0 ? 9 : 18, 0, `${msg} to register online`, d === 0
        ? 'Register online before midnight to get your ballot in the mail.'
        : 'Register online so your ballot comes in the mail. About 5 minutes.');
  }
  if (e && state.checklist.voted !== 'done' && ['plan', 'wait-ballot', 'vote', 'reg-in-person'].includes(s)) {
    const inPerson = plan?.how === 'in_person';
    const where = place?.name || 'the voting center';
    if (e.ballotsOut && !inPerson) add('ballot-out', addDays(e.ballotsOut, 2), 17, 30, 'Your ballot should be in your mailbox', plan ? `Your plan: fill it in ${fmtDay(plan.day)}.` : 'Open Minute Man to make your plan.');
    if (plan) {
      const [h, m] = SLOTS[plan.slot] || SLOTS.evening;
      if (inPerson) {
        add('plan-day-before', addDays(plan.day, -1), 19, 0, 'Tomorrow: vote in person', `${where}. Your picks are ready in Minute Man.`);
        add('plan', plan.day, h, m, "It's time to vote", `Head to ${where}${place?.address ? `, ${place.address.split(',').slice(0, 2).join(',')}` : ''}. Your picks are in Minute Man.`);
      } else {
        add('plan-day-before', addDays(plan.day, -1), 19, 0, 'Tomorrow: fill in your ballot', 'Your picks are ready in Minute Man.');
        add('plan', plan.day, h, m, "It's time to vote", 'Grab your ballot. Your picks are in Minute Man.');
      }
    }
    add('e-3', addDays(e.date, -3), 18, 0, `${e.name} is Tuesday`, !plan ? 'Make your plan and fill in your ballot.'
      : inPerson ? `Haven't voted yet? ${where} is open until 8 PM Tuesday.` : 'Still have your ballot? Fill it in tonight.');
    add('e-day', e.date, 9, 0, 'Election Day', inPerson ? `${where} is open until 8 PM tonight.` : 'Drop boxes close at 8 PM tonight.');
    add('e-day-late', e.date, 17, 0, '3 hours left to vote', inPerson ? `${where} closes at 8 PM.` : 'Drop boxes close at 8 PM. Mail is too late now: use a drop box.');
  }
  if (s === 'counted' && plan?.votedAt) add('counted', addDays(plan.votedAt.slice(0, 10), 3), 18, 0, 'Check your ballot was counted', 'It takes 30 seconds on VoteWA.');
  return out.sort((a, b) => a.at.localeCompare(b.at));
}

const fmtDay = (d) => new Date(d + 'T12:00:00Z').toLocaleDateString('en-US', { weekday: 'long', month: 'short', day: 'numeric', timeZone: 'UTC' });

export function v2Routes(route, { db, HttpError, bad, ballotFor, issueSession, hashPw, today, version }) {
  for (const m of V2_MIGRATIONS) try { db.exec(m); } catch { /* already applied */ }

  const getReg = (uid) => db.prepare('SELECT status FROM registrations WHERE user_id=?').get(uid);
  const setReg = (uid, status) => db.prepare(
    `INSERT INTO registrations (user_id, status) VALUES (?,?) ON CONFLICT(user_id) DO UPDATE SET status=excluded.status, updated_at=datetime('now')`,
  ).run(uid, status);
  const part = (uid, eid, kind) => db.prepare('SELECT at FROM participation WHERE user_id=? AND election_id IS ? AND kind=?').get(uid, eid, kind);
  const getPlan = (uid, eid) => {
    const p = db.prepare('SELECT day, slot, how, place_id AS placeId FROM vote_plans WHERE user_id=? AND election_id=?').get(uid, eid);
    return p || null;
  };

  function places(user) {
    if (!user.jurisdiction_id) return [];
    const chain = jurisdictionChain(db, user.jurisdiction_id);
    return db.prepare(`SELECT id, kind, name, address, lat, lng, hours FROM polling_places WHERE jurisdiction_id IN (${chain.map(() => '?').join(',')}) ORDER BY kind, name`).all(...chain);
  }

  const placeRow = (id) => db.prepare('SELECT id, kind, name, address, hours FROM polling_places WHERE id=?').get(id) || null;

  function stateFor(user, d = today()) {
    const election = nextElection(db, user, d);
    const rules = user.jurisdiction_id ? rulesFor(db, user.jurisdiction_id) : {};
    const plan = election && getPlan(user.id, election.id);
    const voted = election && part(user.id, election.id, 'voted');
    const counted = election && part(user.id, election.id, 'counted');
    const state = voterState({ user, reg: getReg(user.id), plan, voted, counted, election, rules, today: d });
    return { state, plan: plan && { ...plan, votedAt: voted?.at || null }, election, rules };
  }

  // People you invited or who invited you (accepted friendships). Status only, never picks.
  function people(user, eid) {
    return db.prepare(
      `SELECT u.id, u.name, r.status reg,
        (SELECT 1 FROM vote_plans p WHERE p.user_id=u.id AND p.election_id IS ?) plan,
        (SELECT 1 FROM participation x WHERE x.user_id=u.id AND x.election_id IS ? AND x.kind='voted') voted
       FROM friendships f JOIN users u ON u.id = CASE WHEN f.a=? THEN f.b ELSE f.a END
       LEFT JOIN registrations r ON r.user_id=u.id
       WHERE (f.a=? OR f.b=?) AND f.status='accepted' ORDER BY u.name`,
    ).all(eid, eid, user.id, user.id, user.id).map((p) => ({
      id: p.id, name: p.name || 'Someone',
      registered: p.reg === 'confirmed' || p.reg === 'submitted', plan: !!p.plan, voted: !!p.voted,
    }));
  }

  // Real counts of neighbors (same area) who did each step. Hidden below PROOF_MIN.
  function proof(user, eid) {
    if (!user.jurisdiction_id || !eid) return null;
    const n = (sql) => db.prepare(sql).get(user.jurisdiction_id, eid).n;
    const planned = n('SELECT COUNT(*) n FROM vote_plans p JOIN users u ON u.id=p.user_id WHERE u.jurisdiction_id=? AND p.election_id=?');
    const voted = n(`SELECT COUNT(*) n FROM participation p JOIN users u ON u.id=p.user_id WHERE u.jurisdiction_id=? AND p.election_id=? AND p.kind='voted'`);
    const area = user.home_label?.split(',')[0] || null;
    return { area, planned: planned >= PROOF_MIN ? planned : null, voted: voted >= PROOF_MIN ? voted : null };
  }

  function home(user) {
    const d = today();
    const { state, plan, election, rules } = stateFor(user, d);
    const contests = election ? ballotFor(user, election) : [];
    return {
      version, today: d,
      me: { id: user.id, name: user.name || '', homeLabel: user.home_label, jurisdictionId: user.jurisdiction_id || null, covered: !!rules.covered, saved: !user.guest, invite: inviteCode(db, user) },
      step: state.step, checklist: state.checklist, election: state.election, registration: state.regStatus,
      regCommit: user.reg_commit || null,
      plan,
      rules: {
        registerUrl: rules.onlineRegistrationUrl || null, lookupUrl: rules.statusLookupUrl || null,
        registration: rules.registration || null, office: rules.office || null, voting: rules.voting || null,
        voteCenter: rules.voteCenter || null,
      },
      places: places(user),
      ballot: {
        ready: contests.length > 0,
        contests: contests.map((c) => {
          const ids = c.recommendation?.choiceIds || [];
          const picks = c.choices.filter((x) => ids.includes(x.id));
          const src = c.sources.find((s) => ids.every((id) => s.choiceIds.includes(id)));
          return {
            id: c.id, title: c.title, kind: c.kind, voteFor: c.voteFor, description: c.description,
            choices: c.choices.map((x) => ({ id: x.id, label: x.label, party: x.party })),
            pick: picks.map((x) => x.id),
            why: src?.note || c.recommendation?.why || null,
            source: src ? { name: src.name, url: src.url } : picks.length ? { name: 'Minute Man', url: null } : null,
          };
        }),
      },
      people: people(user, election?.id ?? null),
      proof: proof(user, election?.id),
      reminders: remindersFor({ state, plan, user, place: plan?.placeId ? placeRow(plan.placeId) : null, today: d }),
    };
  }

  // ---- account: made silently on first open; saving it with an email is optional ----
  route('POST', '/api/v2/start', async ({ body }) => {
    const id = Number(db.prepare(`INSERT INTO users (email, name, pw_hash, guest) VALUES (?, ?, ?, 1)`)
      .run(`guest-${crypto.randomUUID()}@device.invalid`, '', await hashPw(crypto.randomUUID())).lastInsertRowid);
    const ref = body.ref && db.prepare('SELECT id FROM users WHERE ref_code=?').get(String(body.ref).trim().toUpperCase());
    if (ref && ref.id !== id) {
      db.prepare('UPDATE users SET referred_by=? WHERE id=?').run(ref.id, id);
      db.prepare(`INSERT OR IGNORE INTO friendships (a, b, status) VALUES (?,?,'accepted')`).run(ref.id, id);
    }
    const token = issueSession(id);
    // Guests have no password to sign back in with, so their session lasts (years, not 30 days).
    db.prepare('UPDATE sessions SET expires_at=? WHERE token=?').run(new Date(Date.now() + 5 * 365 * 86400000).toISOString(), token);
    return { token };
  }, { auth: false });

  route('POST', '/api/v2/save', async ({ user, body }) => {
    const email = String(body.email || '').trim().toLowerCase();
    if (!/^\S+@\S+\.\S+$/.test(email)) throw bad('Enter your email address.');
    if (String(body.password || '').length < 8) throw bad('Use at least 8 characters for your password.');
    const other = db.prepare('SELECT id FROM users WHERE email=?').get(email);
    if (other && other.id !== user.id) throw new HttpError(409, 'That email already has an account. Sign in with it instead.');
    db.prepare('UPDATE users SET email=?, pw_hash=?, guest=0 WHERE id=?').run(email, await hashPw(body.password), user.id);
    return { ok: true };
  });

  route('GET', '/api/v2/home', ({ user }) => home(user));

  // One endpoint for every answer the flow collects. Returns the new Home so the app redraws once.
  route('POST', '/api/v2/answer', ({ user, body }) => {
    const { state, election, rules } = stateFor(user);
    if ('name' in body) db.prepare('UPDATE users SET name=? WHERE id=?').run(String(body.name || '').trim().slice(0, 40), user.id);
    if (body.registration) {
      const ok = ['unknown', 'unsure', 'not_registered', 'submitted', 'confirmed'];
      if (!ok.includes(body.registration)) throw bad('bad registration answer');
      setReg(user.id, body.registration);
      if (body.registration === 'confirmed' || body.registration === 'submitted') {
        db.prepare('UPDATE users SET reg_commit=NULL WHERE id=?').run(user.id);
        db.prepare(`INSERT OR IGNORE INTO participation (user_id, election_id, kind) VALUES (?, NULL, 'registered')`).run(user.id);
      }
    }
    if ('regCommit' in body) {
      const v = body.regCommit;
      if (v && !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(v)) throw bad('regCommit must be YYYY-MM-DDTHH:MM');
      db.prepare('UPDATE users SET reg_commit=? WHERE id=?').run(v || null, user.id);
    }
    if (body.plan) {
      if (!election) throw bad('No election coming up.');
      const { day, slot, how } = body.plan;
      let { placeId } = body.plan;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day || '') || day > election.date) throw bad('Pick a day on or before Election Day.');
      if (!SLOTS[slot]) throw bad('Pick a time of day.');
      if (!['dropbox', 'mail', 'in_person'].includes(how)) throw bad('Pick how you will vote.');
      if (how === 'in_person') {
        const problem = inPersonProblem(day, slot, election.date, rules.voteCenter);
        if (problem) throw bad(problem);
        const center = places(user).find((p) => p.kind === 'vote_center' && (placeId == null || p.id === placeId));
        if (!center) throw bad('Pick a voting center.');
        placeId = center.id;
      }
      db.prepare(`INSERT INTO vote_plans (user_id, election_id, day, slot, how, place_id) VALUES (?,?,?,?,?,?)
        ON CONFLICT(user_id, election_id) DO UPDATE SET day=excluded.day, slot=excluded.slot, how=excluded.how, place_id=excluded.place_id, at=datetime('now')`)
        .run(user.id, election.id, day, slot, how, placeId ?? null);
      db.prepare(`INSERT OR IGNORE INTO participation (user_id, election_id, kind) VALUES (?,?,'planned')`).run(user.id, election.id);
    }
    for (const kind of ['voted', 'counted']) {
      if (!(kind in body)) continue;
      if (!election) throw bad('No election coming up.');
      if (body[kind]) {
        if (kind === 'voted' && !state.canVote) throw bad(`Ballots go out ${state.election.ballotsOut}.`);
        db.prepare(`INSERT OR IGNORE INTO participation (user_id, election_id, kind) VALUES (?,?,?)`).run(user.id, election.id, kind);
        if (kind === 'counted') db.prepare(`INSERT OR IGNORE INTO participation (user_id, election_id, kind) VALUES (?,?,'voted')`).run(user.id, election.id);
      } else {
        db.prepare('DELETE FROM participation WHERE user_id=? AND election_id=? AND kind=?').run(user.id, election.id, kind);
      }
    }
    return home(db.prepare('SELECT * FROM users WHERE id=?').get(user.id));
  });

  // ---- your people ----
  route('POST', '/api/v2/people', ({ user, body }) => {
    const other = db.prepare('SELECT id FROM users WHERE ref_code=?').get(String(body.code || '').trim().toUpperCase());
    if (!other) throw new HttpError(404, "That invite code didn't match anyone.");
    if (other.id === user.id) throw bad("That's your own code.");
    db.prepare(`INSERT INTO friendships (a, b, status) VALUES (?,?,'accepted') ON CONFLICT(a, b) DO UPDATE SET status='accepted'`).run(other.id, user.id);
    return { ok: true };
  });
  route('DELETE', '/api/v2/people/:id', ({ user, params }) => {
    db.prepare('DELETE FROM friendships WHERE (a=?1 AND b=?2) OR (a=?2 AND b=?1)').run(user.id, Number(params.id));
    return { ok: true };
  });
  route('GET', '/api/v2/invite/:code', ({ params }) => {
    const u = db.prepare('SELECT name FROM users WHERE ref_code=?').get(String(params.code).toUpperCase());
    if (!u) throw new HttpError(404, 'invite not found');
    return { name: (u.name || '').split(/\s+/)[0] || null };
  }, { auth: false });

  // ---- versions: every install reports what it runs; the developer can list them ----
  route('POST', '/api/v2/device', ({ user, body }) => {
    const id = String(body.deviceId || '').slice(0, 80);
    if (!id) throw bad('deviceId required');
    db.prepare(`INSERT INTO devices (device_id, platform, version, native_version, user_id) VALUES (?,?,?,?,?)
      ON CONFLICT(device_id) DO UPDATE SET platform=excluded.platform, version=excluded.version, native_version=excluded.native_version,
      user_id=excluded.user_id, seen_at=datetime('now')`).run(id, String(body.platform || ''), String(body.version || ''), String(body.nativeVersion || ''), user.id);
    return { ok: true, latest: version };
  });
  // The phone app's update check (worker -> here). Records the version only; keeps the user it had.
  route('POST', '/api/ota/seen', ({ body }) => {
    const id = String(body.deviceId || '').slice(0, 80);
    if (!id) throw bad('deviceId required');
    db.prepare(`INSERT INTO devices (device_id, platform, version, native_version) VALUES (?,?,?,?)
      ON CONFLICT(device_id) DO UPDATE SET platform=excluded.platform, version=excluded.version,
      native_version=excluded.native_version, seen_at=datetime('now')`)
      .run(id, String(body.platform || '').slice(0, 20), String(body.version || '').slice(0, 20), String(body.nativeVersion || '').slice(0, 20));
    return { ok: true };
  }, { auth: false });
  route('GET', '/api/admin/devices', () => db.prepare(
    `SELECT d.device_id deviceId, d.platform, d.version, d.native_version nativeVersion, d.seen_at seenAt, u.name, u.home_label homeLabel
     FROM devices d LEFT JOIN users u ON u.id=d.user_id ORDER BY d.seen_at DESC LIMIT 500`).all(), { auth: 'admin' });

  return { home };
}
