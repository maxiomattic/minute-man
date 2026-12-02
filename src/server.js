// Local/dev server: Node http -> Fetch handler, plus static files from public/.
import { createServer } from 'node:http';
import { existsSync } from 'node:fs';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { dirname, extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openNodeDb } from './db.js';
import { createApp } from './app.js';
import { seed as seedTx } from './seed.js';
import { seedWa } from './seed-wa.js';
import { configureClock } from './time.js';

// v2 (CVAS_REGION=wa): Washington data, real date, Pacific time. CVAS_PREVIEW=1 adds the Nov 2026 preview ballot.
// v1 showcase (default): Waxahachie, TX on Oct 1, 2026. Set CVAS_DEMO_DATE= (empty) for the real date.
const wa = process.env.CVAS_REGION === 'wa';
const preview = process.env.CVAS_PREVIEW === '1';
const seed = wa ? (db) => seedWa(db, { preview }) : seedTx;
configureClock({ zone: process.env.CVAS_ZONE || (wa ? 'America/Los_Angeles' : 'America/Chicago'), demoDate: process.env.CVAS_DEMO_DATE ?? (wa ? null : '2026-10-01') });

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
// Static files: v1 serves public/; v2 serves the build (www/), or web/ + web/static/ unbuilt with CVAS_STATIC=web,web/static.
const staticDirs = (process.env.CVAS_STATIC || (wa ? 'www' : 'public')).split(',').map((d) => join(root, d));
const dbPath = process.env.CVAS_DB || join(root, 'data', wa ? 'wa.db' : 'cvas.db');
const fresh = !existsSync(dbPath);
const db = await openNodeDb(dbPath);
if (wa) await seed(db);
else if (fresh || process.env.CVAS_SEED) await seed(db, { force: true });

// Feed photos on disk next to the database (data/media), one file per unguessable key.
const mediaDir = join(dirname(dbPath), 'media');
await mkdir(mediaDir, { recursive: true });
const TYPE = { webp: 'image/webp', jpg: 'image/jpeg' };
const media = {
  put: (key, bytes) => writeFile(join(mediaDir, key), bytes),
  get: async (key) => { try { return { type: TYPE[key.split('.').pop()], body: await readFile(join(mediaDir, key)) }; } catch { return null; } },
  delete: (key) => unlink(join(mediaDir, key)).catch(() => {}),
};

// The version the build stamped (www/version.json); 'dev' when serving web/ unbuilt.
let version = 'dev';
try { version = JSON.parse(await readFile(join(root, 'www', 'version.json'), 'utf8')).version || 'dev'; } catch {}
// v2 has no passwords; sign-in codes are printed to this log instead of emailed.
// CVAS_NO_MAIL=1 acts like the live worker before it can send email (guest start, no codes).
// CVAS_TEST_CODES=1 shows sign-in codes on screen (as the preview's test mode does), for the e2e tests.
// CVAS_FAKE_GEOCODE=1: a few fixed addresses (e2e tests), no calls to the Census geocoder.
const geocode = process.env.CVAS_FAKE_GEOCODE ? (await import('../e2e/fake-geocode.js')).fakeGeocode : undefined;
const handle = createApp(db, {
  adminToken: process.env.CVAS_ADMIN_TOKEN, seed, media, version, passwords: !wa, geocode, debug: !!process.env.CVAS_DEBUG,
  testCodes: !!process.env.CVAS_TEST_CODES, ...(process.env.CVAS_NO_MAIL ? { mailer: null } : {}),
});
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2', '.png': 'image/png',
};

createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  if (url.pathname.startsWith('/api/')) {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const r = await handle(new Request(url, {
      method: req.method,
      headers: req.headers,
      body: ['GET', 'HEAD', 'OPTIONS'].includes(req.method) ? undefined : Buffer.concat(chunks),
    }));
    res.writeHead(r.status, Object.fromEntries(r.headers));
    res.end(Buffer.from(await r.arrayBuffer()));
    return;
  }
  let p = normalize(decodeURIComponent(url.pathname)).replace(/^(\.\.[/\\])+/, '');
  if (p === '/' || !extname(p)) p = '/index.html';
  for (const dir of staticDirs) {
    try {
      const data = await readFile(join(dir, p));
      res.writeHead(200, { 'content-type': MIME[extname(p)] || 'application/octet-stream', 'cache-control': 'no-cache' });
      return res.end(data);
    } catch { /* next dir */ }
  }
  res.writeHead(404).end('not found');
}).listen(Number(process.env.PORT || 8787), process.env.HOST || '127.0.0.1', function () {
  console.log(`Minute Man on http://${this.address().address}:${this.address().port}`);
});
