// The real Nov 3, 2026 Benton County ballot with BCRP's picks, seen with the clock set before it (preview seed).
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { openNodeDb } from '../src/db.js';
import { createApp } from '../src/app.js';
import { seedWa, wa2026Payload } from '../src/seed-wa.js';
import { configureClock } from '../src/time.js';
import BALLOT from '../src/data/ballot-wa-benton-2026.json' with { type: 'json' };
import BCRP from '../src/data/endorsements-wa.json' with { type: 'json' };

const GEO = {
  'LD8 West Richland': { state: 'WA', county: 'Benton County', place: 'West Richland', cd: '4', sldu: '8', sldl: '8' },
  'LD16 West Richland': { state: 'WA', county: 'Benton County', place: 'West Richland', cd: '4', sldu: '16', sldl: '16' },
  'Spokane': { state: 'WA', county: 'Spokane County', place: 'Spokane', cd: '5', sldu: '3', sldl: '3' },
};
let handle;
const mail = [];
let db;
before(async () => {
  configureClock({ zone: 'America/Los_Angeles', demoDate: '2026-10-20' });
  db = await openNodeDb(':memory:');
  await seedWa(db, { preview: true });
  handle = createApp(db, { adminToken: 'adm', geocode: async (a) => GEO[a] || null, version: 'test', passwords: false, mailer: async (m) => mail.push(m) });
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
async function homeAt(address) {
  const token = await start();
  const a = await call('/me/address', { method: 'POST', token, body: { address } });
  return { a, h: await call('/v2/home', { token }) };
}
const race = (h, id) => h.ballot.contests.find((c) => c.id === id);
const pickLabel = (c) => c.choices.filter((x) => c.pick.includes(x.id)).map((x) => x.label);

test('data files: every contest cites the pamphlet, every BCRP row cites bcrpwa.com', () => {
  assert.ok(BALLOT.sources.length >= 1);
  for (const c of BALLOT.contests) assert.match(c.source, /sos\.wa\.gov/);
  for (const e of BCRP) { assert.equal(e.source, 'bcrp'); assert.match(e.url, /^https:\/\/bcrpwa\.com\//); }
  // No BCRP row for this election names someone who isn't on the ballot (Richland council is off our ballot).
  const p = wa2026Payload();
  assert.equal(p.recommendations.length, BCRP.filter((e) => e.election === 'wa-2026-11' && e.race !== 'RICHLAND-COUNCIL-4').length);
});

test('West Richland LD8: the Nov 2026 ballot, in order, with BCRP picks', async () => {
  const { a, h } = await homeAt('LD8 West Richland');
  assert.equal(a.jurisdictionId, 'wa-benton-ld8');
  assert.equal(h.me.covered, true); // Benton's rules reach the district through the parent chain
  assert.equal(h.places.filter((p) => p.kind === 'dropbox').length, 12); // and so do its drop boxes
  assert.equal(h.election.id, 'wa-2026-11');
  assert.equal(h.election.date, '2026-11-03');
  assert.equal(h.election.regDeadline, '2026-10-26');
  assert.equal(h.election.ballotsOut, '2026-10-16');
  assert.equal(h.ballot.ready, true);
  const ids = h.ballot.contests.map((c) => c.id);
  assert.deepEqual(ids.slice(0, 4), ['wa26-ip26-645', 'wa26-il26-001', 'wa26-il26-638', 'wa26-us-house-4']);
  assert.ok(ids.includes('wa26-state-sen-8') && ids.includes('wa26-state-house-8-1') && ids.includes('wa26-state-house-8-2'));
  assert.ok(!ids.some((id) => /-(14|15|16)(-|$)/.test(id)), 'no other district races');
  assert.equal(ids.length, 27); // 3 measures, Congress, 3 LD8, 8 county offices, 5 Supreme Court, 1 appeals, 5 district court, PUD

  const bcrp = 'Benton County Republican Party';
  const sen = race(h, 'wa26-state-sen-8'); // two Republicans: BCRP chose Galbraith
  assert.deepEqual(pickLabel(sen), ['Gabe Galbraith']);
  assert.equal(sen.source.name, bcrp);
  assert.deepEqual(pickLabel(race(h, 'wa26-us-house-4')), ['Amanda McKinney']);
  assert.deepEqual(pickLabel(race(h, 'wa26-benton-sheriff')), ['Michael (Mike) Clark']);
  assert.deepEqual(pickLabel(race(h, 'wa26-benton-treasurer')), ['Kenneth Spencer Jr']);
  const sc4 = race(h, 'wa26-supreme-4');
  assert.deepEqual(pickLabel(sc4), ['Sean O’Donnell']);
  assert.equal(sc4.source.name, bcrp);
  assert.match(sc4.why, /judicial recommendations/);
  assert.deepEqual(pickLabel(race(h, 'wa26-benton-district-court-1')), ['Michael “Mike” Rio']);
  assert.deepEqual(pickLabel(race(h, 'wa26-benton-pud-2')), ['Micah Valentine']);

  // Measures: BCRP said yes on all three, with their reasons.
  for (const id of ['wa26-ip26-645', 'wa26-il26-001', 'wa26-il26-638']) {
    const m = race(h, id);
    assert.equal(m.kind, 'measure');
    assert.deepEqual(pickLabel(m), ['Yes']);
    assert.equal(m.source.name, bcrp);
    assert.match(m.why, /Vote Yes/);
  }

  // No BCRP endorsement: Minute Man's fill-in, credited to Minute Man.
  const clerk = race(h, 'wa26-benton-clerk');
  assert.deepEqual(pickLabel(clerk), ['Josie Delvin']);
  assert.equal(clerk.source.name, 'Minute Man');
  const appeals = race(h, 'wa26-appeals-3-2-1');
  assert.deepEqual(pickLabel(appeals), ['Tyson R. Hill']);
  assert.equal(appeals.source.name, 'Minute Man');
});

test('West Richland LD16: the LD16 House races instead of LD8, same statewide and county races', async () => {
  const { a, h } = await homeAt('LD16 West Richland');
  assert.equal(a.jurisdictionId, 'wa-benton-ld16');
  const ids = h.ballot.contests.map((c) => c.id);
  assert.ok(!ids.some((id) => /-8(-|$)/.test(id)), 'no LD8 races');
  assert.ok(ids.includes('wa26-state-house-16-1') && ids.includes('wa26-state-house-16-2'));
  assert.equal(ids.length, 26); // 2 LD16 House races; no LD16 Senate race in 2026
  // BCRP didn't endorse in LD16: the only Republican, credited to Minute Man.
  const h1 = race(h, 'wa26-state-house-16-1');
  assert.deepEqual(pickLabel(h1), ['Mark Klicker']);
  assert.equal(h1.source.name, 'Minute Man');
  assert.equal(h1.why, 'The Republican candidate in this race.');
  assert.deepEqual(pickLabel(race(h, 'wa26-state-house-16-2')), ['Skyler Rude']);
  assert.deepEqual(pickLabel(race(h, 'wa26-ip26-645')), ['Yes']);
});

test('a measure without a source position gets no pick', async () => {
  const leader = db.prepare(`SELECT l.id FROM leaders l JOIN users u ON u.id=l.owner_id WHERE u.email='bcrp@sources.cvas.app'`).get().id;
  db.prepare('DELETE FROM recommendations WHERE leader_id=? AND contest_id=?').run(leader, 'wa26-il26-638');
  const { h } = await homeAt('LD8 West Richland');
  const m = race(h, 'wa26-il26-638');
  assert.deepEqual(m.pick, []);
  assert.equal(m.source, null);
  // Put it back through the admin ingest path (the way production loads picks).
  const r = await call('/admin/ingest', { method: 'POST', token: 'adm', body: { recommendations: [{ source: 'bcrp', contestId: 'wa26-il26-638', candidate: 'Yes', note: 'x' }, { source: 'bcrp', contestId: 'wa26-il26-638', candidate: 'Nobody Real' }] } });
  assert.equal(r.recommendations, 1);
  assert.equal(r.skipped.length, 1);
});

test('after the general, LD8 and LD16 voters get the Feb 2027 county special (jurisdiction chain)', async () => {
  configureClock({ zone: 'America/Los_Angeles', demoDate: '2026-12-01' });
  try {
    for (const addr of ['LD8 West Richland', 'LD16 West Richland']) {
      const { h } = await homeAt(addr);
      assert.equal(h.election.id, 'wa-benton-2027-02');
    }
    const { h } = await homeAt('Spokane');
    assert.equal(h.election.id, 'wa-2027-08');
  } finally {
    configureClock({ zone: 'America/Los_Angeles', demoDate: '2026-10-20' });
  }
});

test('the production seed (no preview) has no 2026 ballot but keeps districts', async () => {
  const d = await openNodeDb(':memory:');
  await seedWa(d);
  assert.equal(d.prepare(`SELECT COUNT(*) n FROM elections WHERE id='wa-2026-11'`).get().n, 0);
  assert.equal(d.prepare(`SELECT COUNT(*) n FROM jurisdictions WHERE parent_id='wa-benton'`).get().n, 4);
  await seedWa(d); // safe to run again
});
