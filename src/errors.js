// Error reporting. The app sends client errors (window.onerror, unhandled rejections, failed API calls)
// in small batches to POST /api/v2/errors; server exceptions are recorded here directly. Errors are
// grouped by a fingerprint (kind + normalized message + top stack frame), so one bug is one row with a
// count. The first time a new group appears, Noah gets a phone alert (Simplepush), at most a few an hour.
//
//   GET    /api/admin/errors            groups, most recent first (?source=client|server, ?limit=)
//   GET    /api/admin/errors/:fp        the latest events in one group
//   DELETE /api/admin/errors/:fp        mark it fixed: the group is removed, so a recurrence alerts again

export const ERROR_MIGRATIONS = [
  `CREATE TABLE IF NOT EXISTS error_groups (
    fp TEXT PRIMARY KEY,
    source TEXT NOT NULL,
    kind TEXT NOT NULL,
    message TEXT NOT NULL,
    stack TEXT,
    url TEXT,
    version TEXT,
    platform TEXT,
    count INTEGER NOT NULL DEFAULT 0,
    first_seen TEXT NOT NULL,
    last_seen TEXT NOT NULL,
    alerted INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE TABLE IF NOT EXISTS error_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    fp TEXT NOT NULL,
    at TEXT NOT NULL,
    message TEXT,
    stack TEXT,
    url TEXT,
    version TEXT,
    platform TEXT,
    device_id TEXT,
    user_id INTEGER,
    extra TEXT
  )`,
  'CREATE INDEX IF NOT EXISTS error_events_fp ON error_events(fp, id)',
];

const LIMITS = {
  batch: 20,          // errors per request; the rest are dropped
  perIpMinute: 40,    // errors accepted per IP per minute
  alertsPerHour: 5,   // phone alerts per hour, across all new groups
  keepEvents: 3000,   // newest events kept (groups and their counts are kept until marked fixed)
};
const KINDS = ['error', 'rejection', 'api', 'console', 'server', 'worker', 'sw', 'update'];
const cut = (v, n) => (v == null ? null : String(v).slice(0, n));

// 53-bit string hash (cyrb53): same result in Node and Workers, no async crypto needed.
function hash(str) {
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 2654435761);
    h2 = Math.imul(h2 ^ c, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

/** Same bug, same fingerprint: numbers, ids and line:column positions are dropped. */
export function fingerprint({ source = 'client', kind = 'error', message = '', stack = '' }) {
  const norm = (s) => String(s || '')
    .replace(/https?:\/\/[^\s)]+/g, (u) => u.replace(/[?#].*$/, '').replace(/^https?:\/\/[^/]+/, ''))
    .replace(/:\d+:\d+/g, '')
    .replace(/\b[0-9a-f]{8,}\b/gi, '#')
    .replace(/\d+/g, '#')
    .trim();
  const frame = String(stack || '').split('\n').map((l) => l.trim()).find((l) => /^at |@/.test(l)) || '';
  return hash([source, kind, norm(message).slice(0, 200), norm(frame)].join('|'));
}

/** Simplepush sender (same API as agent-notify). Header values must be plain printable ASCII. */
export function simplepush(token, { fetchImpl = fetch } = {}) {
  const clean = (s, n) => String(s).replace(/[^\x20-\x7e]/g, ' ').slice(0, n);
  return async (title, body) => {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 5000);
    try {
      await fetchImpl('https://api.simplepu.sh/v1/tasks', {
        method: 'POST', signal: ctl.signal,
        headers: { 'API-Token': token, Title: clean(title, 120), Content: clean(body, 1500) },
      });
    } finally { clearTimeout(t); }
  };
}

export function errorReporter(db, { notify = null, label = '' } = {}) {
  for (const m of ERROR_MIGRATIONS) try { db.exec(m); } catch { /* exists */ }
  const perIp = new Map(); // ip -> { start, n }
  let alerts = []; // times of recent alerts
  let writes = 0;
  const now = () => new Date().toISOString();

  function allow(ip, n) {
    const t = Date.now();
    const w = perIp.get(ip);
    if (!w || t - w.start > 60000) {
      if (perIp.size > 5000) perIp.clear();
      perIp.set(ip, { start: t, n });
      return n <= LIMITS.perIpMinute;
    }
    w.n += n;
    return w.n <= LIMITS.perIpMinute;
  }

  async function alert(g) {
    if (!notify) return;
    const t = Date.now();
    alerts = alerts.filter((a) => t - a < 3600000);
    if (alerts.length >= LIMITS.alertsPerHour) return;
    alerts.push(t);
    db.prepare('UPDATE error_groups SET alerted=1 WHERE fp=?').run(g.fp);
    const where = [g.platform, g.version && `v${g.version}`].filter(Boolean).join(' ');
    try {
      await notify(`Minute Man${label ? ` (${label})` : ''}: new ${g.source} error`,
        `${g.message}${where ? `\n${where}` : ''}${g.url ? `\n${g.url}` : ''}\nGET /api/admin/errors/${g.fp}`);
    } catch (e) { console.warn('error alert failed', e?.message); }
  }

  /** Store one error. Returns its group, and alerts when the group is new. */
  async function record(e, ctx = {}) {
    const source = e.source === 'server' ? 'server' : 'client';
    const kind = KINDS.includes(e.kind) ? e.kind : 'error';
    const message = cut(e.message || 'unknown error', 500);
    const stack = cut(e.stack, 4000);
    const fp = fingerprint({ source, kind, message, stack });
    const at = now();
    const n = Math.max(1, Math.min(1000, Number(e.count) || 1));
    const row = {
      fp, source, kind, message, stack, url: cut(e.url, 300), version: cut(e.version, 20),
      platform: cut(e.platform, 20),
    };
    const isNew = !db.prepare('SELECT 1 FROM error_groups WHERE fp=?').get(fp);
    db.prepare(`INSERT INTO error_groups (fp, source, kind, message, stack, url, version, platform, count, first_seen, last_seen)
      VALUES (?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(fp) DO UPDATE SET count=count+excluded.count, last_seen=excluded.last_seen,
      version=excluded.version, platform=excluded.platform, url=COALESCE(excluded.url, url)`)
      .run(fp, source, kind, message, stack, row.url, row.version, row.platform, n, at, at);
    db.prepare(`INSERT INTO error_events (fp, at, message, stack, url, version, platform, device_id, user_id, extra) VALUES (?,?,?,?,?,?,?,?,?,?)`)
      .run(fp, cut(e.at, 30) || at, message, stack, row.url, row.version, row.platform, cut(ctx.deviceId, 80), ctx.userId ?? null,
        e.extra ? cut(JSON.stringify(e.extra), 1000) : null);
    // Keep the event table bounded; groups stay (they're small) until marked fixed.
    if (++writes % 100 === 1) db.prepare('DELETE FROM error_events WHERE id <= (SELECT MAX(id) FROM error_events) - ?').run(LIMITS.keepEvents);
    if (isNew) await alert(row);
    return { fp, isNew };
  }

  /** A server exception: never throws, so the caller can still answer 500. */
  async function server(err, req) {
    try {
      const u = req ? new URL(req.url) : null;
      await record({ source: 'server', kind: 'server', message: `${err?.name || 'Error'}: ${err?.message || err}`, stack: err?.stack,
        url: u ? `${req.method} ${u.pathname}` : null });
    } catch (e) { console.error('could not record server error', e); }
  }

  function routes(route, { HttpError, bad, userForToken }) {
    route('POST', '/api/v2/errors', async ({ req, body, token }) => {
      const list = Array.isArray(body.errors) ? body.errors.slice(0, LIMITS.batch) : null;
      if (!list) throw bad('errors must be a list');
      const ip = req.headers.get('cf-connecting-ip') || req.headers.get('x-forwarded-for') || 'local';
      if (!allow(ip, list.length)) throw new HttpError(429, 'too many error reports');
      const userId = token ? userForToken(token)?.id ?? null : null;
      const deviceId = cut(body.deviceId, 80);
      let stored = 0;
      for (const e of list) {
        if (!e || typeof e !== 'object') continue;
        // The Worker reports its own exceptions here as kind 'worker'; those count as server errors.
        await record({ ...e, source: e.kind === 'worker' ? 'server' : 'client' }, { userId, deviceId });
        stored++;
      }
      return { ok: true, stored };
    }, { auth: false });

    route('GET', '/api/admin/errors', ({ query }) => {
      const src = query.get('source');
      const limit = Math.min(500, Number(query.get('limit')) || 100);
      return db.prepare(`SELECT fp, source, kind, message, url, version, platform, count, first_seen firstSeen, last_seen lastSeen, alerted
        FROM error_groups ${src ? 'WHERE source=?' : ''} ORDER BY last_seen DESC LIMIT ${limit}`).all(...(src ? [src] : []));
    }, { auth: 'admin' });

    route('GET', '/api/admin/errors/:fp', ({ params }) => {
      const group = db.prepare('SELECT * FROM error_groups WHERE fp=?').get(params.fp);
      if (!group) throw new HttpError(404, 'no such error');
      const events = db.prepare(`SELECT at, message, stack, url, version, platform, device_id deviceId, user_id userId, extra
        FROM error_events WHERE fp=? ORDER BY id DESC LIMIT 50`).all(params.fp);
      return { group, events };
    }, { auth: 'admin' });

    route('DELETE', '/api/admin/errors/:fp', ({ params }) => {
      db.prepare('DELETE FROM error_events WHERE fp=?').run(params.fp);
      return { ok: true, removed: db.prepare('DELETE FROM error_groups WHERE fp=?').run(params.fp).changes };
    }, { auth: 'admin' });
  }

  return { record, server, routes };
}
