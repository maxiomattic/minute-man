// Retried writes (Idempotency-Key) are applied once. The app's outbox retries after timeouts and
// reconnects, when the first try may already have reached the server.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { openNodeDb } from '../src/db.js';
import { createApp } from '../src/app.js';
import { seedWa } from '../src/seed-wa.js';
import { configureClock } from '../src/time.js';

const GEO = { '3100 Belmont Blvd, West Richland, WA': { state: 'WA', county: 'Benton County', place: 'West Richland', cd: '4', sldu: '8', sldl: '8', lat: 46.27, lng: -119.37 } };
let handle, db;
before(async () => {
  configureClock({ zone: 'America/Los_Angeles', demoDate: '2027-01-25' }); // ballots are out
  db = await openNodeDb(':memory:');
  await seedWa(db);
  // No mailer: the guest start (the live worker until it can send email). Its start isn't idempotent by nature.
  handle = createApp(db, { adminToken: 'adm', geocode: async (a) => GEO[a] || null, version: '2.0.1', passwords: false, mailer: null });
});
async function req(path, { method = 'GET', body, token, key, app = handle } = {}) {
  const r = await app(new Request('http://t/api' + path, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}), ...(key ? { 'idempotency-key': key } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  }));
  return { status: r.status, replay: r.headers.get('idempotent-replay') === 'true', body: await r.json() };
}
const users = () => db.prepare('SELECT COUNT(*) n FROM users').get().n;
async function voter() {
  const { body: { token } } = await req('/v2/start', { method: 'POST', body: {} });
  await req('/me/address', { method: 'POST', token, body: { address: '3100 Belmont Blvd, West Richland, WA' } });
  await req('/v2/answer', { method: 'POST', token, body: { registration: 'confirmed' } });
  return token;
}

test('a retried start makes one account, not two', async () => {
  const n = users();
  const a = await req('/v2/start', { method: 'POST', body: {}, key: 'start-1' });
  const b = await req('/v2/start', { method: 'POST', body: {}, key: 'start-1' });
  assert.equal(a.status, 200);
  assert.equal(b.body.token, a.body.token);
  assert.ok(b.replay);
  assert.equal(users(), n + 1);
  // A new key is a new request.
  await req('/v2/start', { method: 'POST', body: {}, key: 'start-2' });
  assert.equal(users(), n + 2);
});

test('a late retry of "I voted" does not undo a later "I haven\'t voted"', async () => {
  const t = await voter();
  const voted = await req('/v2/answer', { method: 'POST', token: t, key: 'v-1', body: { voted: true } });
  assert.equal(voted.body.checklist.voted, 'done');
  const undo = await req('/v2/answer', { method: 'POST', token: t, key: 'v-2', body: { voted: false } });
  assert.equal(undo.body.checklist.voted, 'todo');
  const retry = await req('/v2/answer', { method: 'POST', token: t, key: 'v-1', body: { voted: true } });
  assert.ok(retry.replay);
  const home = await req('/v2/home', { token: t });
  assert.equal(home.body.checklist.voted, 'todo');
});

test('keys belong to one account: the same key from someone else runs normally', async () => {
  const a = await voter();
  const b = await voter();
  await req('/v2/answer', { method: 'POST', token: a, key: 'shared', body: { name: 'Ann' } });
  const r = await req('/v2/answer', { method: 'POST', token: b, key: 'shared', body: { name: 'Bob' } });
  assert.equal(r.replay, false);
  assert.equal(r.body.me.name, 'Bob');
});

test('a refused answer is replayed as the same refusal', async () => {
  const t = await voter();
  const a = await req('/v2/answer', { method: 'POST', token: t, key: 'bad-1', body: { registration: 'maybe' } });
  const b = await req('/v2/answer', { method: 'POST', token: t, key: 'bad-1', body: { registration: 'maybe' } });
  assert.equal(a.status, 400);
  assert.equal(b.status, 400);
  assert.deepEqual(b.body, a.body);
});

test('the same key while the first is still running gets 409, then the stored answer', async () => {
  const n = users();
  const [a, b] = await Promise.all([
    req('/v2/start', { method: 'POST', body: {}, key: 'race-1' }),
    req('/v2/start', { method: 'POST', body: {}, key: 'race-1' }),
  ]);
  assert.deepEqual([a.status, b.status].sort(), [200, 409]);
  const c = await req('/v2/start', { method: 'POST', body: {}, key: 'race-1' });
  assert.equal(c.status, 200);
  assert.ok(c.replay);
  assert.equal(users(), n + 1);
});

test('people: a retried add and remove each apply once', async () => {
  const a = await voter();
  const b = await voter();
  const code = (await req('/v2/home', { token: b })).body.me.invite;
  await req('/v2/people', { method: 'POST', token: a, key: 'p-1', body: { code } });
  const id = (await req('/v2/home', { token: a })).body.people[0].id;
  await req(`/v2/people/${id}`, { method: 'DELETE', token: a, key: 'p-2' });
  await req('/v2/people', { method: 'POST', token: a, key: 'p-1', body: { code } }); // late retry of the add
  assert.equal((await req('/v2/home', { token: a })).body.people.length, 0);
});

test('without a key, writes behave as before', async () => {
  const n = users();
  await req('/v2/start', { method: 'POST', body: {} });
  await req('/v2/start', { method: 'POST', body: {} });
  assert.equal(users(), n + 2);
});

test('CORS lets the phone app send the header', async () => {
  const r = await handle(new Request('http://t/api/v2/answer', { method: 'OPTIONS' }));
  assert.match(r.headers.get('access-control-allow-headers'), /idempotency-key/);
});

test('a lost reply to the sign-in code: the retry signs in instead of "code expired"', async () => {
  const mail = [];
  const db2 = await openNodeDb(':memory:');
  await seedWa(db2);
  const app = createApp(db2, { version: '2.0.1', passwords: false, mailer: async (m) => mail.push(m) });
  await req('/v2/code', { app, method: 'POST', body: { email: 'lost@example.org' } });
  const code = mail.at(-1).subject.slice(0, 6);
  const first = await req('/v2/verify', { app, method: 'POST', key: 'verify-1', body: { email: 'lost@example.org', code } });
  const retry = await req('/v2/verify', { app, method: 'POST', key: 'verify-1', body: { email: 'lost@example.org', code } });
  assert.equal(retry.status, 200);
  assert.equal(retry.body.token, first.body.token);
  // Without the key, the used code is gone.
  const bare = await req('/v2/verify', { app, method: 'POST', body: { email: 'lost@example.org', code } });
  assert.equal(bare.status, 400);
});
