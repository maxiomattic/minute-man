// Minute Man v2. One job: make sure you're registered, make sure you vote, and tell you who to vote for.
//
// Speed: the whole app is this file and styles.css, inlined into index.html by scripts/build.mjs.
// Home is one API call (GET /api/v2/home), cached on the device, so the app paints instantly
// (even offline, even at the drop box) and refreshes behind the scenes. Answers given offline wait
// in an outbox and are applied on the device right away.
//
// Updates: web = service worker (sw.js), native = Capgo live updates (notifyAppReady below).
// Settings -> About shows exactly which version is running.

/* global __VERSION__, __BUILT_AT__, __COMMIT__ */
import { SLOTS, earlyDays, slotsFor } from './plan.js';
const VERSION = typeof __VERSION__ !== 'undefined' ? __VERSION__ : 'dev';
const BUILT_AT = typeof __BUILT_AT__ !== 'undefined' ? __BUILT_AT__ : '';
const COMMIT = typeof __COMMIT__ !== 'undefined' ? __COMMIT__ : '';

const Cap = window.Capacitor;
const isNative = !!Cap?.isNativePlatform?.();
const Plugins = Cap?.Plugins || {};
const SITE = 'https://minute-man.careride.workers.dev';
const API = isNative ? SITE : '';
const WEB = isNative ? SITE : location.origin;

// ---------- small helpers ----------
const $ = (s, el = document) => el.querySelector(s);
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const store = {
  get(k, d = null) { try { const v = localStorage.getItem('mm.' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { v == null ? localStorage.removeItem('mm.' + k) : localStorage.setItem('mm.' + k, JSON.stringify(v)); } catch { /* private mode */ } },
};
const noon = (d) => new Date(d + 'T12:00:00Z');
const addDays = (d, n) => new Date(noon(d).getTime() + n * 86400000).toISOString().slice(0, 10);
const between = (a, b) => Math.round((noon(b) - noon(a)) / 86400000);
const fmt = (d, o = { weekday: 'short', month: 'short', day: 'numeric' }) => noon(d).toLocaleDateString('en-US', { ...o, timeZone: 'UTC' });
const fmtLong = (d) => fmt(d, { weekday: 'long', month: 'long', day: 'numeric' });
const inDays = (n) => (n === 0 ? 'today' : n === 1 ? 'tomorrow' : `in ${n} days`);
// [label, short time, hour, minute] for each plan slot (the rules live in plan.js).
const SLOT = Object.fromEntries(Object.entries(SLOTS).map(([k, [hh, mm, label, t]]) => [k, [label, t, hh, mm]]));
const titleCase = (s) => String(s || '').toLowerCase().replace(/\b([a-z])/g, (c) => c.toUpperCase()).replace(/\b(Wa|Nw|Ne|Sw|Se)\b/g, (x) => x.toUpperCase());
const firstName = (n) => String(n || '').trim().split(/\s+/)[0];

let toastTimer;
function toast(msg) {
  let t = $('#toast');
  if (!t) { t = document.createElement('div'); t.id = 'toast'; t.setAttribute('role', 'status'); document.body.append(t); }
  t.textContent = msg; t.className = 'show';
  clearTimeout(toastTimer); toastTimer = setTimeout(() => (t.className = ''), 3200);
}
const haptic = () => { try { Plugins.Haptics?.impact?.({ style: 'LIGHT' }); } catch { /* none */ } };

// ---------- state ----------
const S = {
  token: store.get('token'),        // this device's session (also kept in native Preferences; see keepToken)
  pre: store.get('pre'),             // sign-in in progress: {step, street, city, match, email, signin}. On the device only.
  verify: false,                     // the server asked this (older guest) account to confirm an email
  home: store.get('home'),           // last Home from the server (plus offline answers applied)
  outbox: store.get('outbox', []),   // answers waiting for a connection
  here: store.get('here'),           // {lat,lng} of your home, only on this device, for drop-box distances
  ui: {},                            // what's open on screen right now (not saved)
  loading: false,
};
const deviceId = store.get('device') || (() => { const id = crypto.randomUUID?.() || String(Math.random()).slice(2); store.set('device', id); return id; })();

async function api(path, { method = 'GET', body, timeout = 10000 } = {}) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeout);
  try {
    const r = await fetch(API + '/api' + path, {
      method, signal: ctl.signal,
      headers: { 'content-type': 'application/json', ...(S.token ? { authorization: 'Bearer ' + S.token } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const j = await r.json().catch(() => ({}));
    if (r.status === 401 && S.token) { signedOut(); throw new Error('Please sign in again.'); }
    if (r.status === 403 && j.verify) { S.verify = true; render(); }
    if (!r.ok) throw Object.assign(new Error(j.error || 'Something went wrong. Try again.'), { status: r.status });
    return j;
  } catch (e) {
    if (e.name === 'AbortError' || e instanceof TypeError) throw Object.assign(new Error('No connection right now.'), { offline: true });
    throw e;
  } finally { clearTimeout(timer); }
}

function setHome(h) {
  S.home = h;
  store.set('home', h);
  schedule(h);
}

// The same rules as the server's voterState(), so an answer given offline moves you on right away.
function derive(h) {
  const e = h.election;
  const reg = h.registration;
  const opens = e && (h.plan?.how === 'in_person' && e.centerOpens ? e.centerOpens : e.ballotsOut);
  const canVote = e ? (!opens || h.today >= opens) : false;
  let step;
  if (!h.me.jurisdictionId) step = 'address';
  else if (reg === 'unknown') step = 'reg-ask';
  else if (reg === 'unsure') step = 'reg-check';
  else if (reg === 'not_registered') step = e?.regDeadline && h.today > e.regDeadline ? 'reg-in-person' : 'reg-do';
  else if (!e) step = 'no-election';
  else if (!h.plan) step = 'plan';
  else if (h.checklist.voted !== 'done') step = canVote ? 'vote' : 'wait-ballot';
  else if (h.checklist.counted !== 'done') step = 'counted';
  else step = 'done';
  h.step = step;
  h.checklist.registered = reg === 'confirmed' ? 'done' : reg === 'submitted' ? 'pending' : 'todo';
  h.checklist.plan = h.plan ? 'done' : 'todo';
  return h;
}
function applyLocal(h, a) {
  h = structuredClone(h);
  if ('name' in a) h.me.name = a.name;
  if (a.registration) h.registration = a.registration;
  if ('regCommit' in a) h.regCommit = a.regCommit;
  if (a.registration === 'confirmed' || a.registration === 'submitted') h.regCommit = null;
  if (a.plan) h.plan = { ...a.plan, votedAt: h.plan?.votedAt || null };
  if ('voted' in a) h.checklist.voted = a.voted ? 'done' : 'todo';
  if ('counted' in a) { h.checklist.counted = a.counted ? 'done' : 'todo'; if (a.counted) h.checklist.voted = 'done'; }
  if (a.voted && h.plan) h.plan.votedAt = new Date().toISOString();
  return derive(h);
}

/** Save an answer. Moves the screen on at once; the server confirms (or it waits for a connection). */
async function answer(a, { quiet } = {}) {
  haptic();
  setHome(applyLocal(S.home, a));
  S.ui = {};
  render();
  S.outbox.push(a);
  store.set('outbox', S.outbox);
  await flush(quiet);
}
let flushing = false;
async function flush(quiet) {
  if (flushing || !S.token) return;
  flushing = true;
  try {
    while (S.outbox.length) {
      try {
        const h = await api('/v2/answer', { method: 'POST', body: S.outbox[0] });
        S.outbox.shift();
        store.set('outbox', S.outbox);
        // Later answers still waiting are re-applied on top of the server's answer.
        setHome(S.outbox.reduce(applyLocal, h));
      } catch (e) {
        if (e.offline) { if (!quiet) toast('Saved on this phone. It will sync when you have a connection.'); break; }
        if (e.status === 403) break; // confirm your email first; the answers wait
        S.outbox.shift(); store.set('outbox', S.outbox); toast(e.message); await refresh(); break;
      }
    }
  } finally { flushing = false; render(); }
}

async function refresh() {
  if (!S.token) return;
  if (S.outbox.length) return flush(true);
  try {
    setHome(await api('/v2/home'));
    render();
  } catch (e) { if (!e.offline && e.status !== 403 && S.home) toast(e.message); }
}

// ---------- the session token: kept where it survives app and live updates ----------
// localStorage on the web. On the phone, also Capacitor Preferences (Android SharedPreferences), which
// survives WebView data quirks; live updates keep the same origin, so localStorage survives them too.
const Prefs = () => Plugins.Preferences;
function keepToken(t) {
  S.token = t;
  store.set('token', t);
  try { t ? Prefs()?.set({ key: 'mm.token', value: t }) : Prefs()?.remove({ key: 'mm.token' }); } catch { /* older app without the plugin */ }
}
async function restoreToken() {
  try {
    const v = (await Prefs()?.get({ key: 'mm.token' }))?.value;
    if (v && !S.token) { S.token = v; store.set('token', v); }
    else if (S.token && !v) Prefs()?.set({ key: 'mm.token', value: S.token });
  } catch { /* none */ }
}
const setPre = (p) => { S.pre = p; store.set('pre', p); };

function signedOut() {
  keepToken(null);
  S.home = null; S.outbox = []; S.verify = false; setPre(null);
  ['home', 'outbox', 'here'].forEach((k) => store.set(k, null));
  location.hash = '#/';
  render();
}

// ---------- reminders on the phone (the server decides which; we schedule them on the device) ----------
const LN = () => Plugins.LocalNotifications;
const nid = (s) => { let h = 7; for (const c of s) h = (h * 31 + c.charCodeAt(0)) | 0; return Math.abs(h) % 2000000000; };
async function schedule(h) {
  const ln = LN();
  if (!ln || !h?.reminders) return;
  try {
    if ((await ln.checkPermissions()).display !== 'granted') return;
    const pending = (await ln.getPending()).notifications || [];
    if (pending.length) await ln.cancel({ notifications: pending.map((n) => ({ id: n.id })) });
    const list = h.reminders.slice(0, 40).map((r) => ({ id: nid(r.id + r.at), title: r.title, body: r.body, schedule: { at: new Date(r.at), allowWhileIdle: true } }));
    if (list.length) await ln.schedule({ notifications: list });
  } catch (e) { console.warn('reminders', e); }
}
async function askReminders() {
  const ln = LN();
  if (!ln) return false;
  try {
    const p = await ln.requestPermissions();
    if (p.display === 'granted') { await schedule(S.home); return true; }
  } catch { /* denied */ }
  return false;
}
async function remindersOn() {
  try { return (await LN()?.checkPermissions())?.display === 'granted'; } catch { return false; }
}

// ---------- sharing and links ----------
async function share({ title, text, url }) {
  try {
    if (Plugins.Share) { await Plugins.Share.share({ title, text, url, dialogTitle: title }); return true; }
    if (navigator.share) { await navigator.share({ title, text, url }); return true; }
  } catch (e) { if (/cancel|abort/i.test(String(e?.message || e?.name))) return false; }
  try { await navigator.clipboard.writeText([text, url].filter(Boolean).join(' ')); toast('Copied. Paste it in a text.'); return true; } catch { return false; }
}
const ext = (href, label, cls = 'btn') => `<a class="${cls}" href="${esc(href)}" target="_blank" rel="noopener">${label}</a>`;
const mapUrl = (addr) => `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(addr)}`;

function calendarFor(plan, e, place) {
  const [label, , hh, mm] = SLOT[plan.slot];
  const inPerson = plan.how === 'in_person';
  const title = inPerson ? `Vote in person (${e.name})` : `Vote: fill in my ballot (${e.name})`;
  const where = plan.how === 'mail' ? 'Mailbox (no stamp needed)' : place ? `${place.name}, ${place.address}` : '';
  const vc = S.home?.rules?.voteCenter;
  const details = inPerson
    ? `My plan from Minute Man: vote in person, ${label.toLowerCase()} on ${fmtLong(plan.day)}. ${where}.${vc?.hours ? ` ${vc.hours}` : ''}${vc && !vc.hoursConfirmed ? ` Call ${vc.phone} to check the hours.` : ''} Bring ID if you have it.`
    : `My plan from Minute Man: ${label.toLowerCase()} on ${fmtLong(plan.day)}. ${where}. Ballots are due by 8 PM ${fmtLong(e.date)}.`;
  const p = (n) => String(n).padStart(2, '0');
  const start = `${plan.day.replace(/-/g, '')}T${p(hh)}${p(mm)}00`;
  const endD = new Date(Date.UTC(0, 0, 1, hh, mm + 30));
  const end = `${plan.day.replace(/-/g, '')}T${p(endD.getUTCHours())}${p(endD.getUTCMinutes())}00`;
  if (isNative || /Android/i.test(navigator.userAgent)) {
    return { href: `https://calendar.google.com/calendar/render?action=TEMPLATE&text=${encodeURIComponent(title)}&dates=${start}/${end}&details=${encodeURIComponent(details)}&location=${encodeURIComponent(where)}` };
  }
  const ics = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Minute Man//EN', 'BEGIN:VEVENT', `UID:${plan.day}-${e.id}@minuteman`,
    `DTSTAMP:${new Date().toISOString().replace(/[-:]/g, '').slice(0, 15)}Z`, `DTSTART:${start}`, `DTEND:${end}`,
    `SUMMARY:${title}`, `LOCATION:${where.replace(/,/g, '\\,')}`, `DESCRIPTION:${details.replace(/,/g, '\\,')}`,
    'BEGIN:VALARM', 'TRIGGER:-PT30M', 'ACTION:DISPLAY', 'DESCRIPTION:Time to vote', 'END:VALARM', 'END:VEVENT', 'END:VCALENDAR'].join('\r\n');
  return { href: 'data:text/calendar;charset=utf-8,' + encodeURIComponent(ics), download: 'vote.ics' };
}

// ---------- drop boxes ----------
const miles = (a, b) => {
  const r = (d) => (d * Math.PI) / 180;
  const x = Math.sin(r(b.lat - a.lat) / 2) ** 2 + Math.cos(r(a.lat)) * Math.cos(r(b.lat)) * Math.sin(r(b.lng - a.lng) / 2) ** 2;
  return 3958.8 * 2 * Math.asin(Math.sqrt(x));
};
function boxes() {
  const list = (S.home?.places || []).filter((p) => p.kind === 'dropbox');
  const town = (S.home?.me.homeLabel || '').split(',')[0].toLowerCase();
  return list.map((p) => ({ ...p, mi: S.here && p.lat != null ? miles(S.here, p) : null }))
    .sort((a, b) => (a.mi ?? (a.address.toLowerCase().includes(town) ? 0 : 99)) - (b.mi ?? (b.address.toLowerCase().includes(town) ? 0 : 99)));
}
const placeById = (id) => S.home?.places.find((p) => p.id === id);
const voteCenter = () => S.home?.places.find((p) => p.kind === 'vote_center');
const isInPerson = (h) => h.plan?.how === 'in_person';

// ---------- pieces ----------
const logo = '<img class="logo" src="icon.svg" alt="" width="36" height="36">';
const check = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12.5 4.5 4.5L19 7.5" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const back = (href = '#/') => `<a class="back" href="${href}" aria-label="Back">‹ Back</a>`;

function checklist(h) {
  const c = h.checklist;
  let n = 0;
  const row = (k, label, sub) => {
    const s = c[k];
    n += 1;
    return `<li class="${s}"><span class="dot" ${s === 'pending' ? 'aria-label="In progress"' : ''}>${s === 'done' ? check : n}</span><span><b>${label}</b>${sub ? `<small>${sub}</small>` : ''}</span></li>`;
  };
  const p = h.plan;
  return `<ol class="checklist">
    ${row('registered', 'Registered', c.registered === 'pending' ? "Sent. We'll help you confirm it." : '')}
    ${row('plan', 'Made a plan', p ? `${p.how === 'in_person' ? 'In person' : SLOT[p.slot][0]}, ${fmt(p.day)}` : '')}
    ${row('voted', isInPerson(h) ? 'Voted' : 'Turned in my ballot', '')}
    ${row('counted', 'Ballot counted', '')}
  </ol>`;
}

function countdown(h) {
  const e = h.election;
  if (!e) return '';
  const n = between(h.today, e.date);
  return `<div class="count"><span class="num">${n}</span><span>day${n === 1 ? '' : 's'} until the<br><b>${esc(e.name)}</b><br>${fmt(e.date)}</span></div>`;
}

function proofLine(h) {
  const p = h.proof;
  if (!p?.area) return '';
  if (p.voted) return `<p class="proof">${p.voted} people in ${esc(p.area)} have voted with Minute Man.</p>`;
  if (p.planned) return `<p class="proof">${p.planned} people in ${esc(p.area)} have a voting plan.</p>`;
  return '';
}

// ---------- the step card: the one thing to do next ----------
function stepCard(h) {
  const e = h.election;
  const r = h.rules;
  const ui = S.ui;
  switch (h.step) {
    case 'address': {
      if (ui.match) return `<section class="card step">
        <h2>Is this your home?</h2>
        <p class="big">${esc(titleCase(ui.match.matchedAddress || ui.match.homeLabel))}</p>
        <button class="btn go" data-act="addr-yes">Yes, that's my home</button>
        <button class="btn quiet" data-act="addr-no">No, fix it</button>
      </section>`;
      return `<section class="card step">
        <h2>Where do you live?</h2>
        <p>So we can show your ballot.</p>
        <form data-form="address">
          <label for="street">Street address</label>
          <input id="street" name="street" autocomplete="street-address" placeholder="3100 Belmont Blvd" required value="${esc(ui.street || '')}" aria-describedby="street-hint">
          <p class="hint" id="street-hint">We keep your district, not your street.</p>
          <label for="city">City</label>
          <input id="city" name="city" autocomplete="address-level2" placeholder="West Richland" required value="${esc(ui.city || '')}">
          <button class="btn go" type="submit">Next</button>
        </form>
        ${ui.err ? `<p class="err">${esc(ui.err)}</p>` : ''}
      </section>`;
    }
    case 'reg-ask':
      return `<section class="card step">
        <h2>Are you registered at this address?</h2>
        <button class="btn" data-ans='{"registration":"confirmed"}'>Yes</button>
        <button class="btn" data-ans='{"registration":"unsure"}'>Not sure</button>
        <button class="btn" data-ans='{"registration":"not_registered"}'>No</button>
      </section>`;
    case 'reg-check':
      return `<section class="card step">
        <h2>Let's check. It takes a minute.</h2>
        ${ext(r.lookupUrl, 'Check on VoteWA ↗', 'btn go')}
        <p class="hint">You'll need your name and birth date.</p>
        <h3>What did it say?</h3>
        <button class="btn" data-ans='{"registration":"confirmed"}'>I'm registered here</button>
        <button class="btn" data-ans='{"registration":"not_registered"}'>Not found, or old address</button>
      </section>`;
    case 'reg-do': {
      const left = e?.regDeadline ? between(h.today, e.regDeadline) : null;
      const reg = r.registration || {};
      if (ui.commit) {
        const t = (d, hh) => `${d}T${String(hh).padStart(2, '0')}:00`;
        const sat = addDays(h.today, ((6 - noon(h.today).getUTCDay() + 7) % 7) || 7);
        // Times are wall-clock in Benton County (Pacific), same as the phone's.
        const now = new Date();
        const soon = new Date(now.getTime() + 60 * 60000);
        soon.setMinutes(Math.ceil(soon.getMinutes() / 15) * 15, 0, 0);
        const local = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}T${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
        const opts = [
          ...(now.getHours() < 18 ? [['Tonight, 7 PM', t(h.today, 19)]] : [['In an hour', local(soon)]]),
          ['Tomorrow, 7 PM', t(addDays(h.today, 1), 19)],
          [sat === addDays(h.today, 1) ? 'Saturday morning, 10 AM' : 'Saturday, 10 AM', t(sat, 10)],
        ].filter(([, v]) => !e?.regDeadline || v.slice(0, 10) <= e.regDeadline);
        return `<section class="card step">
          <h2>When should we remind you?</h2>
          ${opts.map(([l, v]) => `<button class="btn" data-commit="${v}">${l}</button>`).join('')}
        </section>`;
      }
      return `<section class="card step">
        <h2>Register online</h2>
        <p class="due ${left != null && left <= 7 ? 'soon' : ''}">About ${reg.minutes || 5} minutes.${left != null ? ` Due <b>${fmt(e.regDeadline)}</b> (${inDays(left)}).` : ''}</p>
        <ul class="needs" aria-label="Have one ready">${(reg.applyNeeds || []).map((n) => `<li>${esc(n)}</li>`).join('')}</ul>
        ${ext(r.registerUrl, 'Register on VoteWA ↗', 'btn go')}
        <p class="hint">You need one of the IDs above.</p>
        <h3>Done?</h3>
        <button class="btn" data-ans='{"registration":"submitted"}'>Yes, I registered</button>
        <button class="btn quiet" data-act="commit">Not yet, remind me</button>
        <details class="more"><summary>Other ways</summary>
        ${reg.futureVoterUrl ? `<p class="small">16 or 17? ${ext(reg.futureVoterUrl, 'Sign up as a Future Voter ↗', 'link')} and you'll be registered on your 18th birthday.</p>` : ''}
        ${h.rules.office ? `<p class="small">In person: ${esc(h.rules.office.name)}, ${esc(h.rules.office.address)}. ${esc(h.rules.office.hours)}. ${esc(h.rules.office.phone)}.</p>` : ''}
        </details>
      </section>`;
    }
    case 'reg-in-person': {
      const o = h.rules.office;
      return `<section class="card step">
        <h2>Register in person</h2>
        <p>Online is closed. In person is open until <b>8 PM, ${fmtLong(e.date)}</b>.</p>
        ${o ? `<p class="big">${esc(o.name)}<br>${esc(o.address)}</p><p>${esc(o.hours)}. ${esc(o.phone)}</p>${ext(mapUrl(o.address), 'Directions ↗', 'btn go')}` : ''}
        <button class="btn" data-ans='{"registration":"submitted"}'>I registered</button>
      </section>`;
    }
    case 'no-election':
      return `<section class="card step"><h2>You're all set</h2><p>No election right now. We'll tell you when one is coming.</p></section>`;
    case 'plan': return planCard(h);
    case 'wait-ballot': {
      if (isInPerson(h)) return `<section class="card step">
        <h2>${h.plan.day === e.date ? "You'll vote on Election Day" : "You'll vote in person"}</h2>
        <p>The voting center opens <b>${fmtLong(e.centerOpens)}</b>.${h.plan.day === e.date ? ' Going early is even better: no line.' : ''}</p>
        ${planSummary(h)}
        <a class="btn quiet" href="#/plan">Change my plan</a>
      </section>`;
      return `<section class="card step">
        <h2>Your ballot comes in the mail</h2>
        <p>Look for it around <b>${fmtLong(addDays(e.ballotsOut, 2))}</b>.</p>
        ${planSummary(h)}
        <a class="btn quiet" href="#/plan">Change my plan</a>
      </section>`;
    }
    case 'vote':
      if (isInPerson(h)) return `<section class="card step">
        <h2>Time to vote</h2>
        ${planSummary(h)}
        <a class="btn go" href="#/ballot">See who to vote for</a>
        <ol class="howto">
          <li>Go to the voting center. Bring ID if you have it.</li>
          <li>Ask for a ballot. Keep your picks open on your phone.</li>
          <li>Fill it in and hand it in before you leave.</li>
        </ol>
        ${h.rules.voteCenter?.alsoNote ? `<p class="small">${esc(h.rules.voteCenter.alsoNote)}</p>` : ''}
        <button class="btn" data-ans='{"voted":true}'>I voted</button>
      </section>`;
      return `<section class="card step">
        <h2>Time to vote</h2>
        ${planSummary(h)}
        <a class="btn go" href="#/ballot">See who to vote for</a>
        <ol class="howto">
          <li>Fill in your ballot with a pen.</li>
          <li><b>Sign the envelope.</b></li>
          <li>${h.plan?.how === 'mail' && between(h.today, e.date) >= 7 ? 'Mail it. No stamp needed.' : 'Drop it off by 8 PM on Election Day.'}</li>
        </ol>
        <button class="btn" data-ans='{"voted":true}'>I turned in my ballot</button>
      </section>`;
    case 'counted': {
      const days = h.plan?.votedAt ? between(h.plan.votedAt.slice(0, 10), h.today) : 3;
      return `<section class="card step done-card">
        <h2>You voted. Thank you!</h2>
        <p>${days < 2 ? "In a couple of days, check it was counted. We'll remind you." : 'Check it was counted. It takes 30 seconds.'}</p>
        ${ext(h.rules.voting?.trackUrl || r.lookupUrl, 'Check on VoteWA ↗', days < 2 ? 'btn' : 'btn go')}
        <button class="btn" data-ans='{"counted":true}'>It says received</button>
        ${isInPerson(h) ? '' : `<p class="small">Signature problem? Send back the county's form right away.</p>`}
      </section>`;
    }
    case 'done':
      return `<section class="card step done-card">
        <h2>Your vote is in. ${check}</h2>
        <p>Now help your people do the same.</p>
        <a class="btn go" href="#/people">Your people</a>
      </section>`;
    default: return '';
  }
}

function planSummary(h) {
  const p = h.plan;
  if (!p) return '';
  const place = placeById(p.placeId);
  if (p.how === 'in_person') {
    const vc = h.rules?.voteCenter;
    return `<div class="plan"><b>Your plan: vote in person</b><p>${fmtLong(p.day)}, ${SLOT[p.slot][1]}</p>
      ${place ? `<p>${esc(place.name)}<br>${esc(place.address)}</p><p>${ext(mapUrl(place.address), 'Directions ↗', 'link')}</p>` : ''}
      ${vc ? `<p class="small">${esc(vc.hours)}${vc.hoursConfirmed ? '' : ` ${esc(vc.hoursNote || '')}`}</p>` : ''}</div>`;
  }
  const how = p.how === 'mail' ? 'Mail it (no stamp needed)' : place ? `${esc(place.name)} drop box` : 'A drop box';
  return `<div class="plan"><b>Your plan</b><p>${fmtLong(p.day)}, ${SLOT[p.slot][1]}</p><p>${how}</p></div>`;
}

// The plan guides; it never shows a menu of ways to vote. It opens on the best way that still works
// (plan.js has the order: in person early, then the paper ballot early, then in person on Election
// Day) and offers the next one only when the voter says this one won't work for them.
// With no voting center known, it's the paper ballot only.
const METHOD_ORDER = ['early', 'paper', 'eday'];
function planOptions(h) {
  const e = h.election;
  const vc = h.rules?.voteCenter;
  const center = voteCenter();
  const now = new Date();
  // Today counts only if there's still a slot left after now.
  const from = (method) => {
    const later = (d) => slotsFor(method, d, e.date, vc).some((k) => d !== h.today || SLOT[k][2] * 60 + SLOT[k][3] > now.getHours() * 60 + now.getMinutes());
    return (d) => d > h.today || (d === h.today && later(d));
  };
  const early = center && vc ? earlyDays(e.date, vc, h.today).filter(from('early')) : [];
  const paperOpen = (e.ballotsOut && h.today < e.ballotsOut) ? addDays(e.ballotsOut, 2) : h.today;
  const paper = [];
  // Return it early. Only with no voting center to send them to does Election Day count here.
  const last = center ? addDays(e.date, -1) : e.date;
  for (let x = paperOpen; x <= last; x = addDays(x, 1)) if (from('paper')(x)) paper.push(x);
  const eday = center && vc && from('eday')(e.date) ? [e.date] : [];
  const days = { early, paper, eday };
  return { vc, center, days, methods: METHOD_ORDER.filter((k) => days[k].length) };
}

function planCard(h) {
  const e = h.election;
  const o = planOptions(h);
  const d = (S.ui.plan ||= {});
  if (!o.methods.includes(d.method)) d.method = o.methods[0];
  if (!d.method) return `<section class="card step"><h2>Voting is over for this election</h2><p>We'll let you know when the next one is coming.</p></section>`;
  const next = o.methods[o.methods.indexOf(d.method) + 1];
  const first = d.method === o.methods[0];
  const kicker = '<p class="kicker">Make your plan</p>';
  const back = (label = 'Back') => `<button class="btn quiet" data-act="plan-back">${label}</button>`;
  const hours = o.vc ? `<p class="small">${esc(o.vc.hours)}${o.vc.hoursConfirmed ? '' : ` ${esc(o.vc.hoursNote || '')}`}</p>` : '';
  const town = o.center ? titleCase(o.center.address.split(',').at(-2)?.trim() || '') : '';
  const day = d.method === 'eday' ? e.date : d.day;

  if (!day) {
    const all = o.days[d.method];
    let opts;
    if (d.method === 'paper') {
      // Weekends first: that's when most people have time to sit down with the ballot.
      opts = all.filter((x) => [0, 6].includes(noon(x).getUTCDay())).slice(0, 3);
      if (all[0] && !opts.includes(all[0])) opts = [all[0], ...opts].slice(0, 3);
    } else opts = all.slice(0, 3);
    const early = d.method === 'early';
    const head = early
      ? `<h2>Vote early, in person</h2>
        <p>Go to the ${esc(o.center.name)} in ${esc(town)} before Election Day. No line, and your vote is in.</p>
        <h3>What day will you go?</h3>`
      : `<h2>${first ? 'Fill in your ballot at home' : 'Then fill in your ballot at home'}</h2>
        <p>${e.ballotsOut && h.today < e.ballotsOut ? `It comes in the mail around ${fmt(addDays(e.ballotsOut, 2))}. ` : ''}Do it early and drop it off.</p>
        <h3>What day will you fill it in?</h3>`;
    const nope = next && (early ? "I can't get there before Election Day" : "I can't do it before Election Day");
    return `<section class="card step">
      ${kicker}
      ${head}
      ${opts.map((x) => `<button class="btn" data-day="${x}">${x === h.today ? 'Today' : fmtLong(x)}</button>`).join('')}
      ${all.length > opts.length ? `<label for="otherday">Another day</label>
      <input id="otherday" type="date" min="${all[0]}" max="${all.at(-1)}" data-otherday>` : ''}
      ${S.ui.dayErr ? `<p class="err">${esc(S.ui.dayErr)}</p>` : ''}
      ${early ? hours : ''}
      ${nope ? `<button class="btn quiet" data-act="plan-next">${nope}</button>` : ''}
      ${!first ? back() : ''}
    </section>`;
  }
  if (!d.slot) {
    const now = new Date();
    const slots = slotsFor(d.method, day, e.date, o.vc)
      .filter((k) => day !== h.today || SLOT[k][2] * 60 + SLOT[k][3] > now.getHours() * 60 + now.getMinutes());
    if (d.method === 'eday') {
      return `<section class="card step">
        ${kicker}
        <h2>${first ? 'Vote in person on Election Day' : 'Then vote in person on Election Day'}</h2>
        <p>${fmtLong(e.date)}, at the ${esc(o.center.name)} in ${esc(town)}. Open until 8 PM.</p>
        <h3>What time will you go?</h3>
        ${slots.map((k) => `<button class="btn" data-slot="${k}">${SLOT[k][0]} <small>(${SLOT[k][1]})</small></button>`).join('')}
        ${!first ? back() : ''}
      </section>`;
    }
    return `<section class="card step">
      ${kicker}
      <h2>What time ${d.method === 'early' ? 'will you go' : 'of day'}?</h2>
      <p>${fmtLong(day)}${d.method === 'early' ? ` at the ${esc(o.center.name)}` : ''}</p>
      ${slots.map((k) => `<button class="btn" data-slot="${k}">${SLOT[k][0]} <small>(${SLOT[k][1]})</small></button>`).join('')}
      ${d.method === 'early' ? hours : ''}
      ${back('Pick a different day')}
    </section>`;
  }
  // Paper ballot: the nearest drop box is the plan. Other boxes and mail sit behind one quiet button.
  const mailOk = between(day, e.date) >= 7;
  const list = boxes();
  const box = (p, cls = 'btn box') => `<button class="${cls}" data-box="${p.id}"><b>${esc(p.name)}</b><small>${esc(p.address)}${p.mi != null ? ` · ${p.mi.toFixed(1)} mi` : ''}${/Drive-up/.test(p.hours || '') ? ' · drive-up' : ''}</small></button>`;
  const [near, ...rest] = list;
  return `<section class="card step">
    ${kicker}
    <h2>Then drop it off here</h2>
    <p>Your closest drop box. Open until 8 PM on Election Day.</p>
    ${near ? box(near) : ''}
    ${S.ui.allBoxes ? `${rest.map((p) => box(p)).join('')}
      ${mailOk ? '<button class="btn box" data-how="mail"><b>Mail it</b><small>No stamp needed. Mail it at least a week before Election Day.</small></button>' : ''}`
    : `<button class="btn quiet" data-act="all-boxes">Somewhere else</button>`}
    ${back()}
  </section>`;
}

// ---------- screens ----------
function welcome() {
  const inviter = S.ui.inviter;
  return `<main class="welcome">
    <section class="hero">
      ${logo}
      <h1>Make sure your vote counts.</h1>
      <p>We check you're registered, remind you, and show you who to vote for.</p>
    </section>
    <section class="start">
    ${inviter ? `<p class="invited">${esc(inviter)} invited you.</p>` : ''}
    <button class="btn go" data-act="start">Get started</button>
    <p class="small">Free. Not run by any party or campaign.</p>
    <button class="link" data-act="signin">I already have an account</button>
    </section>
  </main>`;
}

// Setup (address, registration, the first plan) is one question per screen: no settings, no extras.
const inSetup = (h) => ['address', 'reg-ask', 'reg-check', 'reg-do', 'reg-in-person'].includes(h.step) || (h.step === 'plan' && !h.plan);
// A real gear (the old sun-like one read as a light/dark switch).
const gear = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="7.2" fill="none" stroke="currentColor" stroke-width="3.6" stroke-dasharray="2.83 2.83"/><circle cx="12" cy="12" r="5.6" fill="none" stroke="currentColor" stroke-width="2.2"/><circle cx="12" cy="12" r="2" fill="currentColor"/></svg>';

// Before an account exists: address -> is this you? -> your election -> email -> code.
// Nothing reaches the server's database until the email is confirmed. An older guest account
// (S.verify) goes straight to email -> code and keeps everything it had.
function signInScreens() {
  const p = S.pre || { step: 'email', upgrade: true };
  const ui = S.ui;
  const err = ui.err ? `<p class="err">${esc(ui.err)}</p>` : '';
  const backLink = p.upgrade && p.step === 'email' ? '' : '<a class="back" href="#/" data-act="pre-back" aria-label="Back">‹ Back</a>';
  let body;
  switch (p.step) {
    case 'address':
      body = `<section class="card step">
        <h2>Where do you live?</h2>
        <p>So we can show your ballot.</p>
        <form data-form="lookup">
          <label for="street">Street address</label>
          <input id="street" name="street" autocomplete="street-address" placeholder="3100 Belmont Blvd" required value="${esc(p.street || '')}" aria-describedby="street-hint">
          <p class="hint" id="street-hint">We keep your district, not your street.</p>
          <label for="city">City</label>
          <input id="city" name="city" autocomplete="address-level2" placeholder="West Richland" required value="${esc(p.city || '')}">
          <button class="btn go" type="submit">Next</button>
        </form>${err}
      </section>`;
      break;
    case 'confirm':
      body = `<section class="card step">
        <h2>Is this your home?</h2>
        <p class="big">${esc(titleCase(p.match.matchedAddress || p.match.homeLabel))}</p>
        <button class="btn go" data-act="pre-yes">Yes, that's my home</button>
        <button class="btn quiet" data-act="pre-no">No, fix it</button>
      </section>`;
      break;
    case 'preview': {
      const e = p.match.election;
      const reg = e?.regDeadline && between(p.match.today, e.regDeadline);
      body = `${e ? `<div class="count"><span class="num">${e.daysLeft}</span><span>day${e.daysLeft === 1 ? '' : 's'} until the<br><b>${esc(e.name)}</b> · ${fmt(e.date)}</span></div>` : ''}
        <section class="card step">
          <h2>${e ? `Your next election is ${fmtLong(e.date)}` : 'No election set yet'}</h2>
          ${e && reg >= 0 ? `<p>Register or update your address by <b>${fmtLong(e.regDeadline)}</b> (${inDays(reg)}) to get your ballot in the mail.</p>` : ''}
          ${!p.match.covered ? '<p class="note">Minute Man has the full ballot for Benton County so far. You still get deadlines and reminders.</p>' : '<p>We\'ll check you\'re registered, help you make a plan, and show who to vote for.</p>'}
          <button class="btn go" data-act="pre-next">Keep going</button>
        </section>`;
      break;
    }
    case 'code':
      body = `<section class="card step">
        <h2>Enter the code</h2>
        ${p.testCode ? `<p class="note">Test version: no email is sent yet. Your code is <b>${esc(p.testCode)}</b>.</p>`
          : `<p>We sent a 6-digit code to <b>${esc(p.email)}</b>. It works for 10 minutes.</p>`}
        <form data-form="verify">
          <label for="otp">Code</label>
          <input id="otp" name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9 ]*" maxlength="7" required autofocus>
          <button class="btn go" type="submit">${p.signin ? 'Sign in' : 'Continue'}</button>
        </form>${err}
        <button class="link" data-act="resend">Send a new code</button>
        <button class="link" data-act="pre-email">Use a different email</button>
      </section>
      ${p.testCode ? '' : '<p class="small">Can\'t find it? Check your spam folder.</p>'}`;
      break;
    default: // email
      body = `<section class="card step">
        <h2>${p.upgrade ? 'Confirm your email' : p.signin ? 'Sign in' : "What's your email?"}</h2>
        <p>${p.upgrade ? "Minute Man now signs you in with your email. Confirm it once and you'll stay signed in on this phone. Your answers stay as they are."
          : p.signin ? "We'll email you a code. No password."
          : "It keeps your account yours. We'll email you a code to sign in. No password."}</p>
        <form data-form="sendcode">
          <label for="em">Email</label>
          <input id="em" name="email" type="email" inputmode="email" autocomplete="email" autocapitalize="off" required value="${esc(p.email || '')}">
          <button class="btn go" type="submit">Send my code</button>
        </form>${err}
        ${p.upgrade ? '' : '<p class="small">We only use it to sign you in.</p>'}
      </section>`;
  }
  return `<header class="top">${logo}<span class="name">Minute Man</span></header><main class="setup">${body.replace('</section>', backLink + '</section>')}</main>`;
}

async function sendCode(email) {
  const r = await api('/v2/code', { method: 'POST', body: { email } });
  setPre({ ...(S.pre || { upgrade: true }), email, step: 'code', testCode: r.testCode || null });
}

function homeScreen(h) {
  const setup = inSetup(h);
  const notCovered = h.me.jurisdictionId && !h.me.covered;
  return `<header class="top">${logo}<span class="name">Minute Man</span>${setup ? '' : `<a class="gear" href="#/settings">${gear}<span>Settings</span></a>`}</header>
  <main class="${setup ? 'setup' : 'home'}">
    ${setup ? '' : countdown(h)}
    ${notCovered && !setup ? `<p class="note">Full ballots are for Benton County so far. You still get deadlines and reminders.</p>` : ''}
    ${stepCard(h)}
    ${setup ? '' : `
      ${checklist(h)}
      <ul class="goto">
        <li><a href="#/ballot"><span><b>Who to vote for</b><small>${h.ballot.ready ? `${h.ballot.contests.length} races and measures` : 'Coming with your ballot'}</small></span></a></li>
        <li><a href="#/people"><span><b>Your people</b><small>${h.people.length ? `${h.people.filter((p) => p.voted).length} of ${h.people.length} voted` : 'Family and friends'}</small></span></a></li>
      </ul>
      ${proofLine(h)}`}
    ${S.outbox.length ? '<p class="small sync">Waiting for a connection to sync.</p>' : ''}
  </main>`;
}

function ballotScreen(h, id) {
  const b = h.ballot;
  const e = h.election;
  if (id) {
    const c = b.contests.find((x) => x.id === id);
    if (!c) return ballotScreen(h);
    return `<header class="bar">${back('#/ballot')}</header><main>
      <h1 class="race">${esc(c.title)}</h1>
      ${c.description ? `<p>${esc(c.description)}</p>` : ''}
      ${c.voteFor > 1 ? `<p class="small">Vote for up to ${c.voteFor}.</p>` : ''}
      <ul class="choices">${c.choices.map((x) => `<li class="${c.pick.includes(x.id) ? 'pick' : ''}">${c.pick.includes(x.id) ? check : '<span class="o"></span>'}<span><b>${esc(x.label)}</b>${x.party ? `<small>${esc(x.party)}</small>` : ''}</span></li>`).join('')}</ul>
      ${c.pick.length ? `<div class="why"><b>Why</b><p>${esc(c.why || 'Minute Man fills in a pick where no one we follow made one.')}</p>
        <p class="small">From ${c.source?.url ? ext(c.source.url, esc(c.source.name) + ' ↗', 'link') : esc(c.source?.name || 'Minute Man')}</p></div>` : '<p class="note">No pick here. Vote your conscience.</p>'}
    </main>`;
  }
  return `<header class="bar">${back()}<span>Who to vote for</span></header><main>
    ${!b.ready ? `<section class="card"><h2>Not out yet</h2><p>${e?.ballotsOut ? `Picks will be here by ${fmtLong(e.ballotsOut)}, when ballots go out.` : 'Picks will be here when your ballot is.'}</p></section>` : `
    <p class="small">Tap a race to see why.</p>
    <ul class="ballot">${b.contests.map((c) => {
      const picks = c.choices.filter((x) => c.pick.includes(x.id));
      return `<li><a href="#/ballot/${encodeURIComponent(c.id)}"><small>${esc(c.title)}</small><b>${picks.length ? picks.map((x) => esc(x.label)).join(', ') : '<i>No pick</i>'}</b></a></li>`;
    }).join('')}</ul>
    <p class="small">Picks follow the Benton County Republican Party. Where they didn't endorse, Minute Man fills one in and says so.</p>`}
  </main>`;
}

function peopleScreen(h) {
  const me = h.me;
  const link = `${WEB}/#/join/${me.invite}`;
  const dot = (ok, label) => `<span class="pill ${ok ? 'ok' : ''}">${ok ? check : ''}${label}</span>`;
  return `<header class="bar">${back()}<span>Your people</span></header><main>
    <p class="sub">Who's registered, has a plan and voted. Never how.</p>
    ${h.people.length ? `<ul class="people">${h.people.map((p) => `<li>
      <b>${esc(p.name)}</b>
      <span class="pills">${dot(p.registered, 'Registered')}${dot(p.plan, 'Plan')}${dot(p.voted, 'Voted')}</span>
      ${!p.voted ? `<button class="btn small-btn" data-nudge="${p.id}">Send a reminder</button>` : ''}
    </li>`).join('')}</ul>` : ''}
    ${!me.name ? `<form data-form="name" class="card"><label for="nm">Your name, so they know it's you</label><input id="nm" name="name" autocomplete="given-name" required><button class="btn go" type="submit">Save</button></form>` : `
    <button class="btn go" data-act="invite">Invite someone</button>`}
    <details class="card"><summary>Have a code?</summary>
      <form data-form="join"><label for="code">Their code</label><input id="code" name="code" autocapitalize="characters" required><button class="btn" type="submit">Add them</button></form>
      <p class="small">Your code: <b class="code">${esc(me.invite)}</b></p>
    </details>
    <p class="small">Your link: ${esc(link)}</p>
  </main>`;
}

function settingsScreen(h) {
  return `<header class="bar">${back()}<span>Settings</span></header><main>
    <section class="card">
      <form data-form="name"><label for="nm">Your name</label><input id="nm" name="name" value="${esc(h.me.name)}" autocomplete="given-name"><button class="btn" type="submit">Save name</button></form>
    </section>
    <section class="card"><b>Home</b><p>${esc(h.me.homeLabel || 'Not set')}</p><button class="btn" data-act="move">I moved</button></section>
    ${isNative ? `<section class="card"><b>Reminders</b><p id="remstate">Checking…</p><button class="btn" data-act="reminders">Turn on reminders</button></section>` : ''}
    ${h.me.verified ? `<section class="card">
      <b>Your account</b>
      <p>${esc(h.me.email || '')}</p>
      <p class="small">You stay signed in on this phone. On a new phone, sign in with a code sent to this email.</p>
      <button class="btn quiet" data-act="signout">Sign out</button>
      <button class="btn quiet" data-act="signout-all">Sign out on every device</button>
    </section>` : ''}
    <section class="card about"><b>About</b>
      <p>Minute Man ${esc(VERSION)}${COMMIT ? ` (${esc(COMMIT)})` : ''}</p>
      <p class="small" id="bundle">${BUILT_AT ? `Built ${esc(new Date(BUILT_AT).toLocaleString())}` : ''}</p>
      <p class="small">Server ${esc(h.version || '?')}. Free and open source. Not affiliated with any party, campaign or candidate. Minute Man never knows how you vote.</p>
    </section>
  </main>`;
}

// ---------- render + routing ----------
const root = document.getElementById('app');
function route() {
  const [, name = '', arg] = location.hash.replace(/^#/, '').split('/');
  return { name, arg: arg && decodeURIComponent(arg) };
}
let lastRoute = '';
function render() {
  const r = route();
  if (r.name === 'join' && r.arg) {
    store.set('ref', r.arg.toUpperCase());
    history.replaceState(null, '', '#/');
    if (S.token && S.home) joinCode(r.arg);
    return render();
  }
  const key = location.hash;
  const scroll = key === lastRoute ? window.scrollY : 0;
  const needVerify = S.token && (S.verify || !!S.home?.me?.mustVerify);
  if (needVerify || (!S.token && S.pre)) {
    root.innerHTML = signInScreens();
  } else if (!S.token || !S.home) {
    root.innerHTML = welcome();
    const ref = store.get('ref');
    if (ref && !S.ui.inviter && !S.ui.inviterAsked) {
      S.ui.inviterAsked = true;
      api(`/v2/invite/${ref}`).then((x) => { S.ui.inviter = x.name || 'Someone'; render(); }).catch(() => {});
    }
  } else {
    const h = S.home;
    const plan = r.name === 'plan' && h.election;
    if (plan && !S.ui.plan) S.ui.plan = {};
    root.innerHTML = r.name === 'ballot' ? ballotScreen(h, r.arg)
      : r.name === 'people' ? peopleScreen(h)
      : r.name === 'settings' && !inSetup(h) ? settingsScreen(h)
      : plan ? `<header class="bar">${back()}<span>Your plan</span></header><main class="setup">${planCard(h)}</main>`
      : homeScreen(h);
    if (r.name === 'settings' && !inSetup(h)) aboutDetails();
  }
  if (key !== lastRoute) { window.scrollTo(0, 0); lastRoute = key; } else window.scrollTo(0, scroll);
}

async function aboutDetails() {
  const el = $('#remstate');
  if (el) el.textContent = (await remindersOn()) ? `On. ${S.home.reminders.length} coming up.` : 'Off. Turn them on so you never miss a deadline.';
  const up = Plugins.CapacitorUpdater;
  if (up && $('#bundle')) {
    try {
      const c = await up.current();
      $('#bundle').textContent += ` · Bundle ${c.bundle?.version || c.bundle?.id || 'builtin'} · App ${c.native || '?'}`;
    } catch { /* ignore */ }
  }
}

async function joinCode(code) {
  try {
    await api('/v2/people', { method: 'POST', body: { code } });
    store.set('ref', null);
    toast('Added to your people.');
    await refresh();
  } catch (e) { toast(e.message); }
}

// ---------- events ----------
document.addEventListener('click', async (ev) => {
  const t = ev.target.closest('[data-act],[data-ans],[data-commit],[data-day],[data-slot],[data-box],[data-how],[data-nudge]');
  if (!t) return;
  const d = t.dataset;
  if (d.ans) return answer(JSON.parse(d.ans));
  if (d.commit) {
    await answer({ regCommit: d.commit });
    if (isNative && !(await remindersOn())) await askReminders();
    return toast(`We'll remind you ${fmt(d.commit.slice(0, 10))} at ${new Date('2000-01-01T' + d.commit.slice(11) + ':00').toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}.`);
  }
  if (d.day) { S.ui.plan = { ...S.ui.plan, day: d.day }; S.ui.dayErr = null; haptic(); return render(); }
  if (d.slot) {
    S.ui.plan = { ...S.ui.plan, slot: d.slot };
    if (S.ui.plan.method === 'paper') { haptic(); return render(); }
    // In person: the place is the voting center, so the plan is done.
    const { slot } = S.ui.plan;
    const day = S.ui.plan.method === 'eday' ? S.home.election.date : S.ui.plan.day;
    location.hash = '#/';
    await answer({ plan: { day, slot, how: 'in_person', placeId: voteCenter()?.id ?? null } });
    return planDone();
  }
  if (d.box || d.how) {
    const { day, slot } = S.ui.plan;
    const plan = { day, slot, how: d.how || 'dropbox', placeId: d.box ? Number(d.box) : null };
    location.hash = '#/';
    await answer({ plan });
    return planDone();
  }
  if (d.nudge) {
    const p = S.home.people.find((x) => String(x.id) === d.nudge);
    const e = S.home.election;
    const text = e ? `Hey ${firstName(p?.name)}, ${e.name} is ${fmtLong(e.date)}. ${p?.registered ? "Got your ballot plan?" : 'Make sure you are registered.'} It takes a minute in Minute Man.` : `Hey ${firstName(p?.name)}, don't forget to vote!`;
    return share({ title: 'Reminder', text, url: WEB });
  }
  switch (d.act) {
    case 'start': setPre({ step: 'address' }); return render();
    case 'signin': setPre({ step: 'email', signin: true }); return render();
    case 'pre-back': {
      ev.preventDefault();
      const p = S.pre || {};
      const prev = { confirm: 'address', preview: 'address', email: p.signin || p.upgrade ? null : 'preview', code: 'email' }[p.step];
      S.ui = {};
      setPre(prev ? { ...p, step: prev } : p.upgrade ? { ...p, step: 'email' } : null);
      return render();
    }
    case 'pre-yes': setPre({ ...S.pre, step: 'preview' }); return render();
    case 'pre-no': setPre({ ...S.pre, step: 'address', match: null }); return render();
    case 'pre-next': {
      if (S.pre.match.signin !== 'guest') { setPre({ ...S.pre, step: 'email' }); return render(); }
      // Email sign-in isn't switched on for this server yet: make the account on this phone, as before.
      t.disabled = true;
      try {
        const p = S.pre;
        const r = await api('/v2/start', { method: 'POST', body: { ref: store.get('ref') } });
        keepToken(r.token); store.set('ref', null);
        const city = /,\s*(wa|washington)\b/i.test(p.city) ? p.city : `${p.city}, WA`;
        await api('/me/address', { method: 'POST', body: { address: `${p.street}, ${city}` }, timeout: 20000 });
        if (p.match.lat != null) { S.here = { lat: p.match.lat, lng: p.match.lng }; store.set('here', S.here); }
        setPre(null);
        setHome(await api('/v2/home'));
        reportDevice();
      } catch (e) { toast(e.offline ? 'No connection right now. Try again in a moment.' : e.message); }
      return render();
    }
    case 'pre-email': S.ui = {}; setPre({ ...S.pre, step: 'email' }); return render();
    case 'resend':
      S.ui = {};
      try { await sendCode(S.pre.email); toast('New code sent.'); } catch (e) { S.ui.err = e.message; }
      return render();
    case 'signout-all':
      if (!confirm('Sign out on every phone and computer?')) return undefined;
      await api('/v2/signout', { method: 'POST', body: { everywhere: true } }).catch(() => {});
      return signedOut();
    case 'addr-yes': {
      const m = S.ui.match;
      if (m.lat != null) { S.here = { lat: m.lat, lng: m.lng }; store.set('here', S.here); }
      S.ui = {};
      return refresh();
    }
    case 'addr-no': S.ui.match = null; return render();
    case 'commit': S.ui.commit = true; return render();
    case 'plan-back': {
      // One screen back: drop box -> time -> day -> the way to vote before this one.
      const p = S.ui.plan;
      const { methods } = planOptions(S.home);
      S.ui.dayErr = null; S.ui.allBoxes = false;
      S.ui.plan = p.slot ? { method: p.method, day: p.day }
        : p.day ? { method: p.method }
        : { method: methods[Math.max(0, methods.indexOf(p.method) - 1)] };
      return render();
    }
    case 'plan-next': {
      const { methods } = planOptions(S.home);
      S.ui.dayErr = null;
      S.ui.plan = { method: methods[methods.indexOf(S.ui.plan.method) + 1] || S.ui.plan.method };
      haptic();
      return render();
    }
    case 'all-boxes': S.ui.allBoxes = true; return render();
    case 'invite': {
      const me = S.home.me;
      const e = S.home.election;
      return share({
        title: 'Minute Man',
        text: `I'm using Minute Man to make sure I vote${e ? ` in the ${e.name} (${fmt(e.date)})` : ''}. It checks you're registered, reminds you, and tells you who to vote for. Join me:`,
        url: `${WEB}/#/join/${me.invite}`,
      });
    }
    case 'move': S.home.me.jurisdictionId = null; derive(S.home); location.hash = '#/'; return render();
    case 'reminders': await askReminders(); return aboutDetails();
    case 'signout':
      await api('/v2/signout', { method: 'POST', body: {} }).catch(() => {});
      return signedOut();
    default: return undefined;
  }
});

async function planDone() {
  const h = S.home;
  const place = placeById(h.plan?.placeId);
  const cal = calendarFor(h.plan, h.election, place);
  const text = h.plan.how === 'in_person'
    ? `My voting plan: vote in person, ${SLOT[h.plan.slot][0].toLowerCase()} on ${fmtLong(h.plan.day)}, at ${place?.name || 'the voting center'}. Hold me to it!`
    : `My voting plan: ${SLOT[h.plan.slot][0].toLowerCase()} on ${fmtLong(h.plan.day)}, then ${h.plan.how === 'mail' ? 'mail it' : `drop it at ${place?.name || 'a drop box'}`}. Hold me to it!`;
  const sheet = document.createElement('div');
  sheet.className = 'sheet';
  sheet.innerHTML = `<div class="sheet-body card" role="dialog" aria-label="Plan saved">
    <h2>Plan saved ${check}</h2>
    ${planSummary(h)}
    ${isNative ? '<button class="btn go" data-s="rem">Remind me on the day</button>' : ''}
    <a class="btn ${isNative ? '' : 'go'}" href="${esc(cal.href)}" ${cal.download ? `download="${cal.download}"` : 'target="_blank" rel="noopener"'}>Add to my calendar</a>
    <button class="btn" data-s="tell">Text my plan to someone</button>
    <button class="btn quiet" data-s="close">Done</button>
  </div>`;
  document.body.append(sheet);
  sheet.addEventListener('click', async (ev) => {
    const b = ev.target.closest('[data-s]');
    if (ev.target === sheet || b?.dataset.s === 'close') return sheet.remove();
    if (b?.dataset.s === 'rem') { if (await askReminders()) { b.textContent = 'Reminders on ✓'; b.disabled = true; } else toast('Reminders are off. You can turn them on in Settings.'); }
    if (b?.dataset.s === 'tell') share({ title: 'My voting plan', text });
  });
}

// The code form sends itself once 6 digits are in (typed, pasted or filled from the SMS/email suggestion).
document.addEventListener('input', (ev) => {
  if (ev.target.id === 'otp' && ev.target.value.replace(/\D/g, '').length === 6) ev.target.form.requestSubmit();
});

document.addEventListener('change', (ev) => {
  if (!ev.target.matches('[data-otherday]') || !ev.target.value) return;
  const day = ev.target.value;
  const m = S.ui.plan?.method || 'paper';
  if (!planOptions(S.home).days[m].includes(day)) { S.ui.dayErr = m === 'early' ? 'The voting center is closed that day. Pick a weekday.' : 'Pick a day before Election Day.'; return render(); }
  S.ui.dayErr = null;
  S.ui.plan = { ...S.ui.plan, day };
  render();
});

document.addEventListener('submit', async (ev) => {
  const f = ev.target.closest('form[data-form]');
  if (!f) return;
  ev.preventDefault();
  const v = Object.fromEntries(new FormData(f));
  const btn = $('button[type=submit]', f);
  if (btn) btn.disabled = true;
  S.ui.err = null;
  try {
    switch (f.dataset.form) {
      case 'address': {
        S.ui.street = v.street; S.ui.city = v.city;
        const city = /,\s*(wa|washington)\b/i.test(v.city) ? v.city : `${v.city}, WA`;
        const m = await api('/me/address', { method: 'POST', body: { address: `${v.street}, ${city}` }, timeout: 20000 });
        S.ui.match = m;
        // The server set your area already; Home moves on when you confirm the match.
        break;
      }
      case 'lookup': {
        const city = /,\s*(wa|washington)\b/i.test(v.city) ? v.city : `${v.city}, WA`;
        setPre({ ...S.pre, street: v.street, city: v.city });
        const m = await api('/v2/lookup', { method: 'POST', body: { address: `${v.street}, ${city}` }, timeout: 20000 });
        setPre({ ...S.pre, match: m, step: 'confirm' });
        break;
      }
      case 'sendcode':
        await sendCode(String(v.email || '').trim());
        break;
      case 'verify': {
        const p = S.pre || {};
        const ref = store.get('ref');
        const m = p.match;
        const r = await api('/v2/verify', { method: 'POST', body: {
          email: p.email, code: v.code, ref,
          home: m ? { jurisdictionId: m.jurisdictionId, homeLabel: m.homeLabel } : undefined,
        } });
        keepToken(r.token);
        if (m?.lat != null) { S.here = { lat: m.lat, lng: m.lng }; store.set('here', S.here); }
        setPre(null); S.verify = false; S.ui = {};
        setHome(await api('/v2/home'));
        if (ref) { store.set('ref', null); if (!r.created) joinCode(ref); }
        reportDevice();
        if (p.upgrade) toast('Email confirmed. Thanks!');
        break;
      }
      case 'name':
        await answer({ name: v.name });
        break;
      case 'join':
        await joinCode(v.code);
        break;
      default: break;
    }
  } catch (e) {
    S.ui.err = e.offline ? 'No connection right now. Try again in a moment.' : e.message;
    if (!['address', 'lookup', 'sendcode', 'verify'].includes(f.dataset.form)) toast(S.ui.err);
  }
  render();
});

// ---------- versions and updates ----------
async function reportDevice() {
  if (!S.token) return;
  let nativeVersion = '';
  let version = VERSION;
  try {
    const up = Plugins.CapacitorUpdater;
    if (up) { const c = await up.current(); nativeVersion = c.native || ''; version = c.bundle?.version && c.bundle.version !== 'builtin' ? c.bundle.version : VERSION; }
  } catch { /* not native */ }
  api('/v2/device', { method: 'POST', body: { deviceId, platform: isNative ? Cap.getPlatform() : 'web', version, nativeVersion } }).catch(() => {});
}

function boot() {
  // Tell the live updater this bundle started fine, or it rolls back to the last good one.
  try { Plugins.CapacitorUpdater?.notifyAppReady?.(); } catch { /* not native */ }
  render();
  window.addEventListener('hashchange', () => { S.ui = {}; render(); });
  restoreToken().then(() => { render(); if (S.token) { refresh(); reportDevice(); } });
  window.addEventListener('online', () => flush(true));
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    refresh();
    swReg?.update?.().catch(() => {});
  });
  Plugins.App?.addListener?.('backButton', () => {
    if ($('.sheet')) return $('.sheet').remove();
    if (route().name) history.back();
    else Plugins.App.minimizeApp();
  });
}
let swReg = null;
if (!isNative && 'serviceWorker' in navigator && location.protocol === 'https:') {
  navigator.serviceWorker.register('/sw.js').then((r) => { swReg = r; }).catch(() => {});
}
boot();
