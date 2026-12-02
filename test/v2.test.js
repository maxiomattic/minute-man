import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { openNodeDb } from '../src/db.js';
import { createApp } from '../src/app.js';
import { seedWa } from '../src/seed-wa.js';
import { configureClock } from '../src/time.js';
import { remindersFor, voterState } from '../src/v2.js';
import { earlyDays, methodOf, slotsFor } from '../web/plan.js';

const GEO = {
  '3100 Belmont Blvd, West Richland, WA': { state: 'WA', county: 'Benton County', place: 'West Richland', cd: '4', sldu: '8', sldl: '8', lat: 46.27, lng: -119.37 },
  '1 Main St, Spokane, WA': { state: 'WA', county: 'Spokane County', place: 'Spokane', cd: '5', sldu: '3', sldl: '3' },
  '1 Main St, Atlanta, GA': { state: 'GA', county: 'Fulton County', place: 'Atlanta', cd: '5', sldu: '39', sldl: '58' },
};
let handle;
const mail = [];
before(async () => {
  configureClock({ zone: 'America/Los_Angeles', demoDate: '2026-12-01' });
  const db = await openNodeDb(':memory:');
  await seedWa(db);
  handle = createApp(db, { adminToken: 'adm', geocode: async (a) => GEO[a] || null, version: '2.0.1', passwords: false, mailer: async (m) => mail.push(m) });
});
async function call(path, { method = 'GET', body, token, ip = '10.0.0.1' } = {}) {
  const r = await handle(new Request('http://t/api' + path, {
    method, headers: { 'content-type': 'application/json', 'cf-connecting-ip': ip, ...(token ? { authorization: 'Bearer ' + token } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  }));
  const j = await r.json();
  if (!r.ok) throw Object.assign(new Error(j.error), { status: r.status });
  return j;
}
// A new verified account: ask for a code, read it from the captured email, verify.
let signups = 0;
async function start(ref) {
  const n = ++signups;
  const email = `voter${n}@example.org`;
  await call('/v2/code', { method: 'POST', body: { email }, ip: `10.1.0.${n}` });
  const code = mail.findLast((m) => m.to === email).subject.slice(0, 6);
  return (await call('/v2/verify', { method: 'POST', body: { email, code, ref } })).token;
}

test('a new verified account with no address: address is the first step', async () => {
  const t = await start();
  const h = await call('/v2/home', { token: t });
  assert.equal(h.step, 'address');
  assert.equal(h.version, '2.0.1');
  assert.equal(h.me.verified, true);
});

test('Benton County address: covered, drop boxes, next election Feb 9', async () => {
  const t = await start();
  const a = await call('/me/address', { method: 'POST', token: t, body: { address: '3100 Belmont Blvd, West Richland, WA' } });
  assert.equal(a.jurisdictionId, 'wa-benton-ld8'); // Benton County, Legislative District 8
  assert.equal(a.lat, 46.27);
  const h = await call('/v2/home', { token: t });
  assert.equal(h.me.covered, true);
  assert.equal(h.step, 'reg-ask');
  assert.equal(h.election.date, '2027-02-09');
  assert.equal(h.election.regDeadline, '2027-02-01');
  assert.equal(h.places.filter((p) => p.kind === 'dropbox').length, 12);
  const center = h.places.find((p) => p.kind === 'vote_center');
  assert.match(center.address, /7122 W Okanogan Pl, Building F, Kennewick/);
  assert.equal(h.election.centerOpens, '2027-01-20'); // 20 days before Feb 9
  assert.equal(h.rules.voteCenter.hoursConfirmed, false);
  assert.match(h.rules.registerUrl, /votewa/);
  assert.equal(h.ballot.ready, false);
});

test('other WA counties fall back to the state; other states are refused kindly', async () => {
  const t = await start();
  const a = await call('/me/address', { method: 'POST', token: t, body: { address: '1 Main St, Spokane, WA' } });
  assert.equal(a.jurisdictionId, 'wa');
  const h = await call('/v2/home', { token: t });
  assert.equal(h.me.covered, false);
  assert.equal(h.election.date, '2027-08-03'); // county specials aren't theirs
  await assert.rejects(call('/me/address', { method: 'POST', token: t, body: { address: '1 Main St, Atlanta, GA' } }), /Benton County/);
});

test('the flow: not sure -> not registered -> committed -> registered -> plan -> wait for ballot', async () => {
  const t = await start();
  await call('/me/address', { method: 'POST', token: t, body: { address: '3100 Belmont Blvd, West Richland, WA' } });
  let h = await call('/v2/answer', { method: 'POST', token: t, body: { registration: 'unsure' } });
  assert.equal(h.step, 'reg-check');
  h = await call('/v2/answer', { method: 'POST', token: t, body: { registration: 'not_registered', regCommit: '2026-12-03T19:00' } });
  assert.equal(h.step, 'reg-do');
  assert.ok(h.reminders.some((r) => r.id === 'reg-commit'));
  assert.ok(h.reminders.some((r) => r.id === 'reg-7'));
  h = await call('/v2/answer', { method: 'POST', token: t, body: { registration: 'submitted' } });
  assert.equal(h.step, 'plan');
  assert.equal(h.regCommit, null);
  assert.ok(!h.reminders.some((r) => r.id.startsWith('reg')), 'registering silences registration reminders');
  await assert.rejects(call('/v2/answer', { method: 'POST', token: t, body: { plan: { day: '2027-03-01', slot: 'evening', how: 'dropbox' } } }), /on or before/);
  h = await call('/v2/answer', { method: 'POST', token: t, body: { plan: { day: '2027-01-30', slot: 'morning', how: 'dropbox', placeId: h.places[0].id } } });
  assert.equal(h.step, 'wait-ballot');
  assert.equal(h.checklist.plan, 'done');
  const plan = h.reminders.find((r) => r.id === 'plan');
  assert.equal(plan.at, '2027-01-30T17:00:00.000Z'.replace('.000', '')); // 9 AM Pacific
  await assert.rejects(call('/v2/answer', { method: 'POST', token: t, body: { voted: true } }), /Ballots go out/);
});

test('in person early: only days and times the voting center is open; reminders give the place', async () => {
  const t = await start();
  await call('/me/address', { method: 'POST', token: t, body: { address: '3100 Belmont Blvd, West Richland, WA' } });
  let h = await call('/v2/answer', { method: 'POST', token: t, body: { registration: 'confirmed' } });
  const plan = (day, slot) => call('/v2/answer', { method: 'POST', token: t, body: { plan: { day, slot, how: 'in_person' } } });
  await assert.rejects(plan('2027-01-19', 'morning'), /not open that day/); // before it opens
  await assert.rejects(plan('2027-01-23', 'morning'), /not open that day/); // Saturday
  await assert.rejects(plan('2027-01-26', 'evening'), /closed at that time/); // closes 4:30
  h = await plan('2027-01-20', 'afternoon');
  const center = h.places.find((p) => p.kind === 'vote_center');
  assert.equal(h.plan.how, 'in_person');
  assert.equal(h.plan.placeId, center.id);
  assert.equal(h.step, 'wait-ballot'); // Dec 1: not open yet
  const ids = h.reminders.map((r) => r.id);
  assert.ok(!ids.includes('ballot-out'), 'no mailbox reminder for in-person voters');
  const r = h.reminders.find((x) => x.id === 'plan');
  assert.equal(r.at, '2027-01-20T23:00:00Z'); // 3 PM Pacific
  assert.match(r.body, /Benton County Elections Center/);
  assert.match(h.reminders.find((x) => x.id === 'e-day').body, /open until 8 PM/);
  assert.ok(!h.reminders.some((x) => /Drop box|drop box|mailbox/.test(x.body)));
});

test('in person on Election Day: evening allowed until 8 PM', async () => {
  const t = await start();
  await call('/me/address', { method: 'POST', token: t, body: { address: '3100 Belmont Blvd, West Richland, WA' } });
  await call('/v2/answer', { method: 'POST', token: t, body: { registration: 'confirmed' } });
  const h = await call('/v2/answer', { method: 'POST', token: t, body: { plan: { day: '2027-02-09', slot: 'evening', how: 'in_person' } } });
  assert.equal(h.plan.day, '2027-02-09');
  assert.equal(h.reminders.find((x) => x.id === 'plan').at, '2027-02-10T02:30:00Z'); // 6:30 PM Pacific
});

test('outside Benton (no voting center known): in-person plans are refused', async () => {
  const t = await start();
  await call('/me/address', { method: 'POST', token: t, body: { address: '1 Main St, Spokane, WA' } });
  await call('/v2/answer', { method: 'POST', token: t, body: { registration: 'confirmed' } });
  await assert.rejects(call('/v2/answer', { method: 'POST', token: t, body: { plan: { day: '2027-07-20', slot: 'morning', how: 'in_person' } } }), /voting center/);
});

test('in-person voters can mark voted once the center opens, before ballots go out', () => {
  const election = { id: 'e', name: 'February Special Election', date: '2027-02-09', registration_deadline: '2027-02-01', early_voting_start: '2027-01-22' };
  const rules = { voteCenter: { opensDaysBefore: 20 } };
  const base = { user: { jurisdiction_id: 'wa-benton' }, reg: { status: 'confirmed' }, voted: null, counted: null, election, rules, today: '2027-01-20' };
  assert.equal(voterState({ ...base, plan: { day: '2027-01-20', slot: 'morning', how: 'in_person' } }).step, 'vote');
  assert.equal(voterState({ ...base, plan: { day: '2027-01-30', slot: 'morning', how: 'dropbox' } }).step, 'wait-ballot');
});

test('plan rules: early days skip weekends; slots follow center hours', () => {
  const vc = { opensDaysBefore: 20, weekdaysOnly: true, open: '08:30', close: '16:30', electionDayClose: '20:00' };
  const days = earlyDays('2027-02-09', vc, '2027-01-01');
  assert.equal(days[0], '2027-01-20');
  assert.equal(days.at(-1), '2027-02-08');
  assert.ok(!days.includes('2027-01-23') && !days.includes('2027-01-24'));
  assert.equal(days.length, 14);
  assert.deepEqual(slotsFor('early', '2027-01-20', '2027-02-09', vc), ['morning', 'lunch', 'afternoon']);
  assert.deepEqual(slotsFor('eday', '2027-02-09', '2027-02-09', vc), ['morning', 'lunch', 'afternoon', 'evening']);
  assert.deepEqual(slotsFor('paper', '2027-01-30', '2027-02-09', null), ['morning', 'lunch', 'evening']);
  assert.equal(methodOf({ how: 'in_person', day: '2027-02-09' }, '2027-02-09'), 'eday');
  assert.equal(methodOf({ how: 'in_person', day: '2027-02-01' }, '2027-02-09'), 'early');
  assert.equal(methodOf({ how: 'mail', day: '2027-02-01' }, '2027-02-09'), 'paper');
});

test('voted -> counted, and the step and reminders follow', () => {
  const election = { id: 'e', name: 'February Special Election', date: '2027-02-09', registration_deadline: '2027-02-01', early_voting_start: '2027-01-22' };
  const user = { jurisdiction_id: 'wa-benton' };
  const reg = { status: 'confirmed' };
  const plan = { day: '2027-01-30', slot: 'evening', how: 'dropbox', votedAt: '2027-01-30 03:00:00' };
  const today = '2027-01-30';
  let s = voterState({ user, reg, plan, voted: null, counted: null, election, rules: {}, today });
  assert.equal(s.step, 'vote');
  s = voterState({ user, reg, plan, voted: { at: 'x' }, counted: null, election, rules: {}, today });
  assert.equal(s.step, 'counted');
  const r = remindersFor({ state: s, plan, user, today, now: new Date('2027-01-30T20:00:00Z') });
  assert.deepEqual(r.map((x) => x.id), ['counted']);
  s = voterState({ user, reg, plan, voted: { at: 'x' }, counted: { at: 'y' }, election, rules: {}, today });
  assert.equal(s.step, 'done');
});

test('your people: invite code links two accounts, both see status (never picks)', async () => {
  const mom = await start();
  await call('/v2/answer', { method: 'POST', token: mom, body: { name: 'Mom' } });
  const code = (await call('/v2/home', { token: mom })).me.invite;
  assert.equal((await call(`/v2/invite/${code}`)).name, 'Mom');
  const kid = await start(code);
  await call('/v2/answer', { method: 'POST', token: kid, body: { name: 'Sam', registration: 'confirmed' } });
  const h = await call('/v2/home', { token: mom });
  assert.deepEqual(h.people, [{ id: h.people[0].id, name: 'Sam', registered: true, plan: false, voted: false }]);
  const k = await call('/v2/home', { token: kid });
  assert.equal(k.people[0].name, 'Mom');
});

test('devices report their version; admin can list them', async () => {
  const t = await start();
  const r = await call('/v2/device', { method: 'POST', token: t, body: { deviceId: 'd1', platform: 'web', version: '2.0.1' } });
  assert.equal(r.latest, '2.0.1');
  await call('/ota/seen', { method: 'POST', body: { deviceId: 'd2', platform: 'android', version: '2.0.0', nativeVersion: '2.0.0' } });
  const list = await call('/admin/devices', { token: 'adm' });
  assert.deepEqual(list.map((d) => d.deviceId).sort(), ['d1', 'd2']);
});

test('admin can remove a device and the account on it', async () => {
  const t = await start();
  await call('/v2/device', { method: 'POST', token: t, body: { deviceId: 'd1', platform: 'web', version: '2.0.1' } });
  const r = await call('/admin/devices/d1?account=1', { method: 'DELETE', token: 'adm' });
  assert.equal(r.deletedAccount, true);
  assert.ok(!(await call('/admin/devices', { token: 'adm' })).some((d) => d.deviceId === 'd1'));
  await assert.rejects(call('/v2/home', { token: t }));
});
