// v2 sign-in: email codes, rate limits, long sessions, sign-out, and old guest accounts.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { openNodeDb } from '../src/db.js';
import { createApp } from '../src/app.js';
import { seedWa } from '../src/seed-wa.js';
import { configureClock } from '../src/time.js';
import { CODE_TRIES, newCode } from '../src/auth.js';

const GEO = { '3100 Belmont Blvd, West Richland, WA': { state: 'WA', county: 'Benton County', place: 'West Richland', cd: '4', sldu: '8', sldl: '8', lat: 46.27, lng: -119.37, matchedAddress: '3100 BELMONT BLVD, WEST RICHLAND, WA, 99353' } };
let handle;
let db;
const mail = [];
before(async () => {
  configureClock({ zone: 'America/Los_Angeles', demoDate: '2026-12-01' });
  db = await openNodeDb(':memory:');
  await seedWa(db);
  handle = createApp(db, { adminToken: 'adm', geocode: async (a) => GEO[a] || null, passwords: false, mailer: async (m) => mail.push(m) });
});
let ipN = 0;
const freshIp = () => `10.9.${Math.floor(++ipN / 250)}.${ipN % 250}`;
async function raw(path, { method = 'GET', body, token, ip = freshIp() } = {}) {
  const r = await handle(new Request('http://t/api' + path, {
    method, headers: { 'content-type': 'application/json', 'cf-connecting-ip': ip, ...(token ? { authorization: 'Bearer ' + token } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  }));
  return { status: r.status, data: await r.json() };
}
async function call(path, opts) {
  const r = await raw(path, opts);
  if (r.status >= 400) throw Object.assign(new Error(r.data.error), { status: r.status, data: r.data });
  return r.data;
}
const codeFor = (email) => mail.findLast((m) => m.to === email).subject.slice(0, 6);
const wrong = (c) => String((Number(c) + 1) % 1000000).padStart(6, '0');
async function signIn(email, extra = {}) {
  await call('/v2/code', { method: 'POST', body: { email } });
  return call('/v2/verify', { method: 'POST', body: { email, code: codeFor(email), ...extra.body }, token: extra.token });
}
const back = (token, days) => db.prepare('UPDATE sessions SET expires_at=? WHERE token=?').run(new Date(Date.now() + days * 86400000).toISOString(), token);

test('codes are 6 digits and vary', () => {
  const seen = new Set(Array.from({ length: 200 }, newCode));
  for (const c of seen) assert.match(c, /^\d{6}$/);
  assert.ok(seen.size > 190);
});

test('no passwords: sign-up, sign-in and the old guest start are gone', async () => {
  assert.equal((await raw('/login', { method: 'POST', body: { email: 'a@b.c', password: 'xxxxxxxx' } })).status, 404);
  assert.equal((await raw('/signup', { method: 'POST', body: { email: 'a@b.c', name: 'x', password: 'xxxxxxxx' } })).status, 404);
  assert.equal((await raw('/v2/start', { method: 'POST', body: {} })).status, 404);
  assert.equal((await raw('/v2/save', { method: 'POST', body: {} })).status, 404);
});

test('preview before signing in: area and election, nothing stored', async () => {
  const users = db.prepare('SELECT COUNT(*) n FROM users').get().n;
  const p = await call('/v2/lookup', { method: 'POST', body: { address: '3100 Belmont Blvd, West Richland, WA' } });
  assert.equal(p.jurisdictionId, 'wa-benton-ld8');
  assert.equal(p.homeLabel, 'West Richland, WA');
  assert.equal(p.covered, true);
  assert.equal(p.election.date, '2027-02-09');
  assert.equal(p.election.regDeadline, '2027-02-01');
  assert.equal(p.election.daysLeft, 70);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM users').get().n, users);
  await assert.rejects(call('/v2/lookup', { method: 'POST', body: { address: 'nowhere at all' } }), /couldn't find/);
});

test('new account: code by email, the stored code is only a hash, verify gives a session with the home set', async () => {
  const email = 'New.Voter@Example.org ';
  const r = await call('/v2/code', { method: 'POST', body: { email } });
  assert.deepEqual(r, { ok: true, minutes: 10 });
  const code = codeFor('new.voter@example.org');
  assert.match(code, /^\d{6}$/);
  const row = db.prepare('SELECT * FROM login_codes WHERE email=?').get('new.voter@example.org');
  assert.ok(!JSON.stringify(row).includes(code), 'code is not stored in the clear');
  assert.equal(row.hash.length, 64);
  const v = await call('/v2/verify', { method: 'POST', body: { email, code, home: { jurisdictionId: 'wa-benton-ld8', homeLabel: 'West Richland, WA' } } });
  assert.equal(v.created, true);
  const h = await call('/v2/home', { token: v.token });
  assert.equal(h.me.verified, true);
  assert.equal(h.me.email, 'new.voter@example.org');
  assert.equal(h.me.jurisdictionId, 'wa-benton-ld8');
  assert.equal(h.step, 'reg-ask');
  // A code works once.
  await assert.rejects(call('/v2/verify', { method: 'POST', body: { email, code } }), /expired/);
});

test('same answer whether or not the email has an account', async () => {
  await signIn('has-account@example.org');
  db.prepare('DELETE FROM rate_events').run();
  const a = await raw('/v2/code', { method: 'POST', body: { email: 'has-account@example.org' } });
  const b = await raw('/v2/code', { method: 'POST', body: { email: 'no-account@example.org' } });
  assert.equal(a.status, b.status);
  assert.deepEqual(a.data, b.data);
});

test('signing in again on a new device reaches the same account', async () => {
  const one = await signIn('twodevices@example.org');
  await call('/v2/answer', { method: 'POST', token: one.token, body: { name: 'Pat' } });
  db.prepare('DELETE FROM rate_events').run();
  const two = await signIn('twodevices@example.org');
  assert.equal(two.created, false);
  assert.notEqual(one.token, two.token);
  assert.equal((await call('/v2/home', { token: two.token })).me.name, 'Pat');
  assert.equal((await call('/v2/home', { token: one.token })).me.name, 'Pat', 'the first device stays signed in');
});

test('wrong codes: a few tries, then the code is dead even if the right one comes next', async () => {
  const email = 'fumble@example.org';
  await call('/v2/code', { method: 'POST', body: { email } });
  const code = codeFor(email);
  for (let i = 1; i < CODE_TRIES; i++) {
    await assert.rejects(call('/v2/verify', { method: 'POST', body: { email, code: wrong(code) } }), new RegExp(`${CODE_TRIES - i} tr`));
  }
  const last = await raw('/v2/verify', { method: 'POST', body: { email, code: wrong(code) } });
  assert.equal(last.status, 429);
  const late = await raw('/v2/verify', { method: 'POST', body: { email, code } });
  assert.equal(late.status, 429);
  assert.match(late.data.error, /Get a new code/);
  // A new code starts fresh.
  db.prepare('DELETE FROM rate_events').run();
  await call('/v2/code', { method: 'POST', body: { email } });
  assert.ok((await call('/v2/verify', { method: 'POST', body: { email, code: codeFor(email) } })).token);
});

test('a code from another email does not work, and malformed codes count as tries', async () => {
  await call('/v2/code', { method: 'POST', body: { email: 'x1@example.org' } });
  await call('/v2/code', { method: 'POST', body: { email: 'x2@example.org' } });
  await assert.rejects(call('/v2/verify', { method: 'POST', body: { email: 'x1@example.org', code: codeFor('x2@example.org') === codeFor('x1@example.org') ? wrong(codeFor('x1@example.org')) : codeFor('x2@example.org') } }), /isn't right/);
  await assert.rejects(call('/v2/verify', { method: 'POST', body: { email: 'x1@example.org', code: '12' } }), /3 tries/);
  await assert.rejects(call('/v2/verify', { method: 'POST', body: { email: 'never-asked@example.org', code: '123456' } }), /expired/);
});

test('codes expire after 10 minutes', async () => {
  const email = 'slow@example.org';
  await call('/v2/code', { method: 'POST', body: { email } });
  db.prepare('UPDATE login_codes SET expires_at=? WHERE email=?').run(new Date(Date.now() - 1000).toISOString(), email);
  const r = await raw('/v2/verify', { method: 'POST', body: { email, code: codeFor(email) } });
  assert.equal(r.status, 400);
  assert.match(r.data.error, /expired/);
});

test('rate limits: per email (30 s gap, 5 an hour) and per IP (10 an hour)', async () => {
  db.prepare('DELETE FROM rate_events').run();
  const email = 'spam@example.org';
  await call('/v2/code', { method: 'POST', body: { email } });
  const again = await raw('/v2/code', { method: 'POST', body: { email } });
  assert.equal(again.status, 429);
  assert.match(again.data.error, /30 seconds/);
  // Four more, spaced out (move earlier sends back in time).
  for (let i = 0; i < 4; i++) {
    db.prepare(`UPDATE rate_events SET at=? WHERE key=?`).run(new Date(Date.now() - 60000).toISOString(), 'code-email:' + email);
    await call('/v2/code', { method: 'POST', body: { email } });
  }
  db.prepare(`UPDATE rate_events SET at=? WHERE key=?`).run(new Date(Date.now() - 60000).toISOString(), 'code-email:' + email);
  const sixth = await raw('/v2/code', { method: 'POST', body: { email } });
  assert.equal(sixth.status, 429);
  assert.match(sixth.data.error, /an hour/);
  // An hour later it works again.
  db.prepare(`UPDATE rate_events SET at=? WHERE key=?`).run(new Date(Date.now() - 3700000).toISOString(), 'code-email:' + email);
  await call('/v2/code', { method: 'POST', body: { email } });

  const ip = '203.0.113.7';
  for (let i = 0; i < 10; i++) await call('/v2/code', { method: 'POST', ip, body: { email: `ip${i}@example.org` } });
  const r = await raw('/v2/code', { method: 'POST', ip, body: { email: 'ip10@example.org' } });
  assert.equal(r.status, 429);
  assert.match(r.data.error, /from here/);
});

test('bad emails are refused; a failed send says so', async () => {
  await assert.rejects(call('/v2/code', { method: 'POST', body: { email: 'not-an-email' } }), /email address/);
  const broken = createApp(db, { passwords: false, mailer: async () => { throw new Error('down'); } });
  const r = await broken(new Request('http://t/api/v2/code', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'fail@example.org' }) }));
  assert.equal(r.status, 502);
  assert.match((await r.json()).error, /couldn't send/);
});

test('an old guest account must verify an email, and keeps its data', async () => {
  // How the earlier versions made a guest: silently, with a long session and no email.
  const id = Number(db.prepare(`INSERT INTO users (email, name, pw_hash, guest, jurisdiction_id, home_label) VALUES (?, 'Lee', 'x', 1, 'wa-benton-ld8', 'West Richland, WA')`)
    .run(`guest-${crypto.randomUUID()}@device.invalid`).lastInsertRowid);
  db.prepare(`INSERT INTO registrations (user_id, status) VALUES (?, 'confirmed')`).run(id);
  const guestToken = 'guest-token-' + id;
  db.prepare('INSERT INTO sessions (token, user_id, expires_at) VALUES (?,?,?)').run(guestToken, id, new Date(Date.now() + 4 * 365 * 86400000).toISOString());

  for (const [m, p, body] of [['GET', '/v2/home'], ['POST', '/v2/answer', { name: 'x' }], ['POST', '/me/address', { address: '3100 Belmont Blvd, West Richland, WA' }], ['POST', '/v2/people', { code: 'X' }]]) {
    const r = await raw(p, { method: m, token: guestToken, body });
    assert.equal(r.status, 403, `${m} ${p} needs a verified email`);
    assert.equal(r.data.verify, true);
  }
  const v = await signIn('lee@example.org', { token: guestToken });
  assert.equal(v.created, false);
  const h = await call('/v2/home', { token: v.token });
  assert.equal(h.me.id, id, 'same account');
  assert.equal(h.me.name, 'Lee');
  assert.equal(h.me.email, 'lee@example.org');
  assert.equal(h.registration, 'confirmed');
  assert.equal(h.me.jurisdictionId, 'wa-benton-ld8');
  assert.equal((await raw('/v2/home', { token: guestToken })).status, 401, 'the guest token is retired');
});

test('a guest who verifies an email that already has an account signs in to that account', async () => {
  const owner = await signIn('owner@example.org');
  await call('/v2/answer', { method: 'POST', token: owner.token, body: { name: 'Owner' } });
  const gid = Number(db.prepare(`INSERT INTO users (email, name, pw_hash, guest) VALUES (?, '', 'x', 1)`).run(`guest-${crypto.randomUUID()}@device.invalid`).lastInsertRowid);
  db.prepare('INSERT INTO sessions (token, user_id, expires_at) VALUES (?,?,?)').run('g2', gid, new Date(Date.now() + 86400000).toISOString());
  db.prepare('DELETE FROM rate_events').run();
  const v = await signIn('owner@example.org', { token: 'g2' });
  assert.equal((await call('/v2/home', { token: v.token })).me.name, 'Owner');
});

test('a recognized device stays signed in: old but active sessions renew; revoked ones end', async () => {
  const { token } = await signIn('longtime@example.org');
  const exp = () => Date.parse(db.prepare('SELECT expires_at FROM sessions WHERE token=?').get(token).expires_at);
  assert.ok(exp() > Date.now() + 364 * 86400000, 'a new session lasts a year');
  // Signed in 11 months ago and used now and then: 30 days left, and using it renews it to a year.
  back(token, 30);
  await call('/v2/home', { token });
  assert.ok(exp() > Date.now() + 364 * 86400000, 'used sessions slide forward');
  // Expired (unused for over a year): sign in again.
  back(token, -1);
  assert.equal((await raw('/v2/home', { token })).status, 401);
});

test('sign out ends this device; sign out everywhere ends them all', async () => {
  const a = await signIn('many@example.org');
  db.prepare('DELETE FROM rate_events').run();
  const b = await signIn('many@example.org');
  db.prepare('DELETE FROM rate_events').run();
  const c = await signIn('many@example.org');
  await call('/v2/signout', { method: 'POST', token: a.token, body: {} });
  assert.equal((await raw('/v2/home', { token: a.token })).status, 401);
  assert.equal((await raw('/v2/home', { token: b.token })).status, 200);
  await call('/v2/signout', { method: 'POST', token: b.token, body: { everywhere: true } });
  assert.equal((await raw('/v2/home', { token: b.token })).status, 401);
  assert.equal((await raw('/v2/home', { token: c.token })).status, 401);
});

test('an invite link made before signing up connects you to the inviter', async () => {
  const inv = await signIn('inviter@example.org');
  await call('/v2/answer', { method: 'POST', token: inv.token, body: { name: 'Ina' } });
  const code = (await call('/v2/home', { token: inv.token })).me.invite;
  const v = await signIn('invitee@example.org', { body: { ref: code } });
  assert.equal((await call('/v2/home', { token: v.token })).people[0].name, 'Ina');
});

test('test mode (preview only): the code comes back instead of an email, and still has to be entered', async () => {
  const sent = mail.length;
  const app = createApp(db, { passwords: false, mailer: async (m) => mail.push(m), testCodes: true });
  const post = async (path, body) => (await app(new Request('http://t/api' + path, { method: 'POST', headers: { 'content-type': 'application/json', 'cf-connecting-ip': freshIp() }, body: JSON.stringify(body) }))).json();
  const r = await post('/v2/code', { email: 'tester@example.org' });
  assert.match(r.testCode, /^\d{6}$/);
  assert.equal(mail.length, sent, 'no email sent');
  assert.match((await post('/v2/verify', { email: 'tester@example.org', code: wrong(r.testCode) })).error, /isn't right/);
  assert.ok((await post('/v2/verify', { email: 'tester@example.org', code: r.testCode })).token);
  // The normal app never returns the code.
  const normal = await call('/v2/code', { method: 'POST', body: { email: 'tester2@example.org' } });
  assert.equal(normal.testCode, undefined);
});

test('no mailer yet (the live worker before a sending domain): guest start as before, no email gate', async () => {
  const app = createApp(db, { passwords: false, mailer: null, geocode: async (a) => GEO[a] || null });
  const req = async (path, { method = 'POST', body, token } = {}) => {
    const r = await app(new Request('http://t/api' + path, { method, headers: { 'content-type': 'application/json', 'cf-connecting-ip': freshIp(), ...(token ? { authorization: 'Bearer ' + token } : {}) }, body: body && JSON.stringify(body) }));
    return { status: r.status, data: await r.json() };
  };
  assert.equal((await req('/v2/lookup', { body: { address: '3100 Belmont Blvd, West Richland, WA' } })).data.signin, 'guest');
  assert.equal((await req('/v2/code', { body: { email: 'nomail@example.org' } })).status, 503);
  const { token } = (await req('/v2/start', { body: {} })).data;
  await req('/me/address', { body: { address: '3100 Belmont Blvd, West Richland, WA' }, token });
  const h = (await req('/v2/home', { method: 'GET', token })).data;
  assert.equal(h.step, 'reg-ask');
  assert.equal(h.me.mustVerify, false);
  // The app with a mailer has no guest start, and asks that same guest to confirm an email.
  assert.equal((await raw('/v2/start', { method: 'POST', body: {} })).status, 404);
  assert.equal((await raw('/v2/home', { token })).status, 403);
});
