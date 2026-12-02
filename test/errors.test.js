import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { openNodeDb } from '../src/db.js';
import { createApp } from '../src/app.js';
import { seedWa } from '../src/seed-wa.js';
import { configureClock } from '../src/time.js';
import { fingerprint, simplepush } from '../src/errors.js';

let handle;
const alerts = [];
before(async () => {
  configureClock({ zone: 'America/Los_Angeles', demoDate: '2026-12-01' });
  const db = await openNodeDb(':memory:');
  await seedWa(db);
  let boom = false;
  handle = createApp(db, {
    adminToken: 'adm', version: '2.0.1', label: 'test',
    notify: async (title, body) => { alerts.push({ title, body }); },
    // A seed that throws gives us a route that fails with a real server exception.
    seed: async () => { if (boom) throw new TypeError('seed exploded at row 42'); boom = true; },
  });
  await call('/admin/reseed', { method: 'POST', token: 'adm' });
});
async function call(path, { method = 'GET', body, token, ip = '1.1.1.1', raw } = {}) {
  const r = await handle(new Request('http://t/api' + path, {
    method, headers: { 'content-type': 'application/json', 'cf-connecting-ip': ip, ...(token ? { authorization: 'Bearer ' + token } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  }));
  if (raw) return r;
  const j = await r.json();
  if (!r.ok) throw Object.assign(new Error(j.error), { status: r.status });
  return j;
}
const err = (message, extra = {}) => ({ kind: 'error', message, stack: `Error: ${message}\n    at render (https://x/index.html:1:2345)`, version: '2.0.1', platform: 'web', ...extra });

test('fingerprint: same bug on another line, version or id is the same group', () => {
  const a = fingerprint({ message: 'Cannot read x of undefined (id 123)', stack: 'at f (https://a/index.html:1:200)' });
  const b = fingerprint({ message: 'Cannot read x of undefined (id 987)', stack: 'at f (https://b/index.html?v=2:1:999)' });
  const c = fingerprint({ message: 'Something else', stack: 'at f (https://a/index.html:1:200)' });
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.notEqual(a, fingerprint({ kind: 'api', message: 'Cannot read x of undefined (id 123)', stack: 'at f (https://a/index.html:1:200)' }));
});

test('client errors are grouped, counted, listed for admin, and a new group alerts once', async () => {
  const before = alerts.length;
  await call('/v2/errors', { method: 'POST', body: { deviceId: 'd1', errors: [err('Boom 1'), err('Boom 2'), { kind: 'api', message: 'GET /v2/home 500', count: 3 }] } });
  await call('/v2/errors', { method: 'POST', body: { errors: [err('Boom 7')] } });
  const groups = await call('/admin/errors', { token: 'adm' });
  const boom = groups.find((g) => g.message.startsWith('Boom'));
  assert.equal(boom.count, 3);
  assert.equal(boom.source, 'client');
  assert.equal(groups.find((g) => g.kind === 'api').count, 3);
  assert.equal(alerts.length - before, 2); // two new groups, not four alerts
  assert.match(alerts.at(-1).title, /Minute Man \(test\): new client error/);
  const detail = await call(`/admin/errors/${boom.fp}`, { token: 'adm' });
  assert.equal(detail.events.length, 3);
  assert.equal(detail.events.at(-1).deviceId, 'd1');
});

test('admin routes need the admin token', async () => {
  await assert.rejects(call('/admin/errors'), { status: 401 });
  await assert.rejects(call('/admin/errors', { token: 'nope' }), { status: 401 });
});

test('bad bodies are refused, oversized batches trimmed, long fields cut', async () => {
  await assert.rejects(call('/v2/errors', { method: 'POST', body: { errors: 'x' }, ip: '2.2.2.2' }), { status: 400 });
  const many = Array.from({ length: 50 }, (_, i) => err('Batch ' + i, { message: 'x'.repeat(5000) }));
  const r = await call('/v2/errors', { method: 'POST', body: { errors: many }, ip: '2.2.2.3' });
  assert.equal(r.stored, 20);
  const g = (await call('/admin/errors', { token: 'adm' })).find((x) => x.message.startsWith('xxx'));
  assert.equal(g.message.length, 500);
});

test('rate limit: one IP gets 429 after 40 errors a minute, others are unaffected', async () => {
  const batch = Array.from({ length: 20 }, () => err('Flood'));
  await call('/v2/errors', { method: 'POST', body: { errors: batch }, ip: '3.3.3.3' });
  await call('/v2/errors', { method: 'POST', body: { errors: batch }, ip: '3.3.3.3' });
  await assert.rejects(call('/v2/errors', { method: 'POST', body: { errors: batch }, ip: '3.3.3.3' }), { status: 429 });
  await call('/v2/errors', { method: 'POST', body: { errors: [err('Flood')] }, ip: '4.4.4.4' });
});

test('alerts are capped at 5 an hour however many new kinds appear', async () => {
  const before = alerts.length;
  for (let i = 0; i < 8; i++) await call('/v2/errors', { method: 'POST', body: { errors: [err(`Distinct kind ${'abcdefgh'[i]}`)] }, ip: `5.5.5.${i}` });
  assert.ok(alerts.length - before <= 5);
});

test('server exceptions answer 500 with no details and are recorded as server errors', async () => {
  const r = await call('/admin/reseed', { method: 'POST', token: 'adm', raw: true });
  assert.equal(r.status, 500);
  assert.deepEqual(await r.json(), { error: 'server error' });
  const g = (await call('/admin/errors?source=server', { token: 'adm' }))[0];
  assert.match(g.message, /TypeError: seed exploded/);
  assert.equal(g.url, 'POST /api/admin/reseed');
});

test('worker exceptions reported through the endpoint count as server errors', async () => {
  await call('/v2/errors', { method: 'POST', body: { errors: [{ kind: 'worker', message: 'Error: assets down', url: 'GET /' }] }, ip: '6.6.6.6' });
  assert.ok((await call('/admin/errors?source=server', { token: 'adm' })).some((g) => g.message === 'Error: assets down'));
});

test('marking an error fixed removes it, so it alerts again if it comes back', async () => {
  const g = (await call('/admin/errors', { token: 'adm' })).find((x) => x.message === 'Error: assets down');
  assert.equal((await call(`/admin/errors/${g.fp}`, { method: 'DELETE', token: 'adm' })).removed, 1);
  await assert.rejects(call(`/admin/errors/${g.fp}`, { token: 'adm' }), { status: 404 });
});

test('simplepush sends title and content as plain ASCII headers', async () => {
  let sent;
  await simplepush('tok', { fetchImpl: async (url, o) => { sent = { url, ...o }; return new Response('{}'); } })('Title ✓', 'line 1\nline 2');
  assert.equal(sent.url, 'https://api.simplepu.sh/v1/tasks');
  assert.equal(sent.headers['API-Token'], 'tok');
  assert.equal(sent.headers.Title, 'Title  ');
  assert.equal(sent.headers.Content, 'line 1 line 2');
});
