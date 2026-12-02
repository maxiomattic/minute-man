// Sign-in for v2: a 6-digit code sent to your email. No passwords.
//
// - Codes last 10 minutes and allow 5 tries. Only a hash is stored; the check is constant-time.
// - Asking for a code answers the same whether or not the email has an account.
// - Rate limits: per email (one every 30 s, 5 an hour) and per IP (10 codes, 60 address lookups an hour).
// - Once a device has signed in it stays signed in: sessions last a year and renew as they're used.
//   They end only when you sign out (this device or everywhere) or an admin deletes the device's account.
// - Before signing in, the app can look up an address and preview the election; nothing is stored.
// - Old guest accounts (made silently by earlier versions) keep their data: verifying an email on that
//   device turns the guest into a real account.
import { rulesFor } from './rules.js';
import { nextElection } from './v2.js';

export const AUTH_MIGRATIONS = [
  'ALTER TABLE users ADD COLUMN email_verified INTEGER NOT NULL DEFAULT 0',
  `CREATE TABLE IF NOT EXISTS login_codes (
    email TEXT PRIMARY KEY,
    hash TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0
  )`,
  // One row per rate-limited event (code sent, address looked up). Pruned after a day.
  `CREATE TABLE IF NOT EXISTS rate_events (key TEXT NOT NULL, at TEXT NOT NULL)`,
  'CREATE INDEX IF NOT EXISTS rate_events_key ON rate_events (key, at)',
];

export const CODE_TTL_MIN = 10;
export const CODE_TRIES = 5;
export const SESSION_DAYS = 365;
export const LIMITS = {
  emailGap: 30,            // seconds between codes to one email
  emailHour: 5,            // codes per email per hour
  ipHour: 10,              // codes per IP per hour
  lookupHour: 60,          // address lookups per IP per hour
};

const enc = new TextEncoder();
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
export const normEmail = (e) => String(e || '').trim().toLowerCase();
const validEmail = (e) => e.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);

/** Uniform 6-digit code (rejection sampling, no modulo bias). */
export function newCode() {
  const max = 4294000000; // largest multiple of 1e6 under 2^32
  for (;;) {
    const n = crypto.getRandomValues(new Uint32Array(1))[0];
    if (n < max) return String(n % 1000000).padStart(6, '0');
  }
}
const hashCode = async (email, code) => hex(await crypto.subtle.digest('SHA-256', enc.encode(`minute-man-login:${email}:${code}`)));
function sameHex(a, b) {
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}

export function loginEmail(code) {
  const subject = `${code} is your Minute Man code`;
  const text = `Your Minute Man sign-in code is ${code}\n\nIt works for ${CODE_TTL_MIN} minutes. If you didn't ask for it, you can ignore this email.\n\nMinute Man`;
  const html = `<div style="font-family:system-ui,sans-serif;max-width:420px;margin:0 auto;padding:24px;color:#14213d">
<p style="font-size:16px;margin:0 0 12px">Your Minute Man sign-in code:</p>
<p style="font-size:34px;font-weight:700;letter-spacing:6px;margin:0 0 16px">${code}</p>
<p style="font-size:14px;color:#555;margin:0">It works for ${CODE_TTL_MIN} minutes. If you didn't ask for it, you can ignore this email.</p></div>`;
  return { subject, text, html };
}

/** The default mailer for local work: prints the code to the server log. */
export const logMailer = async ({ to, subject }) => { console.log(`[mail] to ${to}: ${subject}`); };

// No mailer (the live worker before a sending domain exists): sign-in stays as it was before codes,
// a guest account made on first open, so the live app keeps working; email codes switch on by
// themselves once the worker has a mailer.
// testCodes: no email is sent; the code comes back in the answer for the app to show. Only for the
// preview worker until a sending domain exists. Never on the live worker: anyone could sign in as anyone.
export function authRoutes(route, { db, HttpError, bad, issueSession, geocode, matchJurisdiction, mailer, today, testCodes = false }) {
  for (const m of AUTH_MIGRATIONS) try { db.exec(m); } catch { /* already applied */ }
  const emailReady = testCodes || !!mailer;
  const tooMany = (msg) => new HttpError(429, msg);
  const iso = (msAgo) => new Date(Date.now() - msAgo).toISOString();
  const count = (key, ms) => db.prepare('SELECT COUNT(*) n FROM rate_events WHERE key=? AND at > ?').get(key, iso(ms)).n;
  const hit = (key) => db.prepare('INSERT INTO rate_events (key, at) VALUES (?,?)').run(key, new Date().toISOString());
  let pruned = 0;
  const prune = () => {
    if (Date.now() - pruned < 3600000) return;
    pruned = Date.now();
    db.prepare('DELETE FROM rate_events WHERE at < ?').run(iso(86400000));
    db.prepare('DELETE FROM login_codes WHERE expires_at < ?').run(iso(0));
  };

  // ---- before signing in: where you live and what's coming up. Nothing is stored. ----
  route('POST', '/api/v2/lookup', async ({ body, ip }) => {
    prune();
    if (count('lookup:' + ip, 3600000) >= LIMITS.lookupHour) throw tooMany('Too many lookups. Try again in an hour.');
    hit('lookup:' + ip);
    const address = String(body.address || '').trim();
    if (address.length < 5) throw bad('Enter your street address and city.');
    let geo;
    try { geo = await geocode(address); } catch { throw new HttpError(502, "Couldn't reach the address lookup. Try again in a minute."); }
    if (!geo) throw bad("We couldn't find that address. Check the spelling and include the city.");
    const jid = matchJurisdiction(db, geo);
    if (!jid) throw bad("Minute Man works in Benton County, Washington for now. We're adding more places.");
    const e = nextElection(db, { jurisdiction_id: jid }, today());
    const days = (a, b) => Math.round((Date.parse(b + 'T12:00:00Z') - Date.parse(a + 'T12:00:00Z')) / 86400000);
    return {
      jurisdictionId: jid,
      homeLabel: [geo.place, geo.state].filter(Boolean).join(', '),
      matchedAddress: geo.matchedAddress || null,
      lat: geo.lat ?? null, lng: geo.lng ?? null,
      covered: !!rulesFor(db, jid).covered,
      signin: emailReady ? 'email' : 'guest',
      today: today(),
      election: e && { name: e.name, date: e.date, daysLeft: days(today(), e.date), regDeadline: e.registration_deadline, ballotsOut: e.early_voting_start },
    };
  }, { auth: false });

  // ---- step 1: send a code ----
  route('POST', '/api/v2/code', async ({ body, ip }) => {
    prune();
    const email = normEmail(body.email);
    if (!validEmail(email)) throw bad('Enter your email address.');
    if (count('code-email:' + email, LIMITS.emailGap * 1000) > 0) throw tooMany('We just sent a code. Wait 30 seconds to ask for another.');
    if (count('code-email:' + email, 3600000) >= LIMITS.emailHour) throw tooMany('Too many codes for this email. Try again in an hour.');
    if (count('code-ip:' + ip, 3600000) >= LIMITS.ipHour) throw tooMany('Too many codes from here. Try again in an hour.');
    hit('code-email:' + email);
    hit('code-ip:' + ip);
    const code = newCode();
    db.prepare(`INSERT INTO login_codes (email, hash, expires_at, attempts) VALUES (?,?,?,0)
      ON CONFLICT(email) DO UPDATE SET hash=excluded.hash, expires_at=excluded.expires_at, attempts=0`)
      .run(email, await hashCode(email, code), new Date(Date.now() + CODE_TTL_MIN * 60000).toISOString());
    if (testCodes) return { ok: true, minutes: CODE_TTL_MIN, testCode: code };
    if (!mailer) throw new HttpError(503, "Signing in with email isn't ready yet. Go back and tap Get started.");
    try {
      await mailer({ to: email, ...loginEmail(code) });
    } catch (e) {
      console.error('mail failed', e?.code || '', e?.message || e);
      throw new HttpError(502, "We couldn't send the email. Check the address, or try again in a minute.");
    }
    return { ok: true, minutes: CODE_TTL_MIN }; // same answer whether or not the email has an account
  }, { auth: false });

  // ---- step 2: check the code, sign in ----
  // Optional bearer: an unverified (guest) account on this device becomes the verified account.
  // Optional home: the area picked before signing in, for a new account.
  route('POST', '/api/v2/verify', async ({ body, token }) => {
    const email = normEmail(body.email);
    const code = String(body.code || '').replace(/\D/g, '');
    const row = db.prepare('SELECT * FROM login_codes WHERE email=?').get(email);
    if (!row || row.expires_at < new Date().toISOString()) throw bad('That code has expired. Get a new one.');
    if (row.attempts >= CODE_TRIES) throw tooMany('Too many tries. Get a new code.');
    if (code.length !== 6 || !sameHex(await hashCode(email, code), row.hash)) {
      db.prepare('UPDATE login_codes SET attempts=attempts+1 WHERE email=?').run(email);
      const left = CODE_TRIES - row.attempts - 1;
      if (left <= 0) throw tooMany('Too many tries. Get a new code.');
      throw bad(`That code isn't right. ${left} ${left === 1 ? 'try' : 'tries'} left.`);
    }
    db.prepare('DELETE FROM login_codes WHERE email=?').run(email);

    const here = token && db.prepare(
      `SELECT u.* FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token=? AND s.expires_at > ?`,
    ).get(token, new Date().toISOString());
    let user = db.prepare('SELECT * FROM users WHERE email=?').get(email);
    let created = false;
    if (!user && here && !here.email_verified) {
      // A guest (or an account saved before codes) on this device: keep it and its data.
      db.prepare('UPDATE users SET email=?, guest=0 WHERE id=?').run(email, here.id);
      user = db.prepare('SELECT * FROM users WHERE id=?').get(here.id);
    } else if (!user) {
      const id = Number(db.prepare(`INSERT INTO users (email, name, pw_hash) VALUES (?, '', '!')`).run(email).lastInsertRowid);
      user = db.prepare('SELECT * FROM users WHERE id=?').get(id);
      created = true;
    }
    db.prepare('UPDATE users SET email_verified=1, guest=0 WHERE id=?').run(user.id);

    // The area chosen before signing in, unless the account already has one.
    const home = body.home;
    if (home?.jurisdictionId && !user.jurisdiction_id && db.prepare('SELECT 1 FROM jurisdictions WHERE id=?').get(home.jurisdictionId)) {
      db.prepare('UPDATE users SET jurisdiction_id=?, home_label=? WHERE id=?').run(home.jurisdictionId, String(home.homeLabel || '').slice(0, 80) || null, user.id);
    }
    // Joined through an invite link: the inviter becomes one of your people.
    const ref = created && body.ref && db.prepare('SELECT id FROM users WHERE ref_code=?').get(String(body.ref).trim().toUpperCase());
    if (ref && ref.id !== user.id) {
      db.prepare('UPDATE users SET referred_by=? WHERE id=?').run(ref.id, user.id);
      db.prepare(`INSERT OR IGNORE INTO friendships (a, b, status) VALUES (?,?,'accepted')`).run(ref.id, user.id);
    }
    // The guest's old token goes; this device gets a fresh one.
    if (here) db.prepare('DELETE FROM sessions WHERE token=?').run(token);
    return { token: issueSession(user.id), created };
  }, { auth: false });

  // ---- until email works: a guest account on first open (how v2 started) ----
  if (!emailReady) route('POST', '/api/v2/start', async ({ body }) => {
    const id = Number(db.prepare(`INSERT INTO users (email, name, pw_hash, guest) VALUES (?, '', '!', 1)`)
      .run(`guest-${crypto.randomUUID()}@device.invalid`).lastInsertRowid);
    const ref = body.ref && db.prepare('SELECT id FROM users WHERE ref_code=?').get(String(body.ref).trim().toUpperCase());
    if (ref && ref.id !== id) {
      db.prepare('UPDATE users SET referred_by=? WHERE id=?').run(ref.id, id);
      db.prepare(`INSERT OR IGNORE INTO friendships (a, b, status) VALUES (?,?,'accepted')`).run(ref.id, id);
    }
    return { token: issueSession(id) };
  }, { auth: false });

  // ---- sign out: this device, or every device ----
  route('POST', '/api/v2/signout', ({ user, token, body }) => {
    if (body.everywhere) db.prepare('DELETE FROM sessions WHERE user_id=?').run(user.id);
    else db.prepare('DELETE FROM sessions WHERE token=?').run(token);
    return { ok: true };
  }, { unverifiedOk: true });
}

/** Mailer for the Cloudflare Worker: Email Service binding (env.EMAIL), else Resend (env.RESEND_API_KEY). */
export function workerMailer(env) {
  const from = env.MAIL_FROM || 'Minute Man <sign-in@example.invalid>';
  if (env.EMAIL?.send) return (m) => env.EMAIL.send({ from, to: m.to, subject: m.subject, text: m.text, html: m.html });
  if (env.RESEND_API_KEY) {
    return async (m) => {
      const r = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + env.RESEND_API_KEY, 'content-type': 'application/json' },
        body: JSON.stringify({ from, to: [m.to], subject: m.subject, text: m.text, html: m.html }),
      });
      if (!r.ok) throw new Error(`resend ${r.status}: ${(await r.text()).slice(0, 200)}`);
    };
  }
  return null; // no mailer: see authRoutes
}
