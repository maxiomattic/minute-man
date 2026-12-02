// Cloudflare entry: static web app from Workers Assets, /api/* forwarded to one
// SQLite-backed Durable Object that owns the database.
//
// Live updates for the phone app (Capgo updater, self-hosted): the app POSTs /api/ota/check on
// launch with the bundle it runs; we answer with the bundle built into this deploy (www/ota/*.zip,
// described by www/version.json) when it's newer. The app downloads it in the background and
// switches to it the next time it's backgrounded.
import { DurableObject } from 'cloudflare:workers';
import { durableDb } from './db.js';
import { createApp } from './app.js';
import { r2Media, sqliteMedia } from './engine/feedposts.js';
import { seed } from './seed.js';
import { seedWa } from './seed-wa.js';
import { configureClock } from './time.js';
import { workerMailer } from './auth.js';

export class CvasDb extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    configureClock({ zone: env.CVAS_ZONE || 'America/Chicago', demoDate: env.CVAS_DEMO_DATE || null });
    this.db = durableDb(ctx.storage);
    // Feed photos go to R2 (binding MEDIA). The DO reads and writes them itself, so uploads (base64 JSON)
    // and image GETs pass through the Worker unchanged. Without the binding, small blobs live in SQLite.
    const media = env.MEDIA ? r2Media(env.MEDIA) : sqliteMedia(this.db);
    const wa = env.CVAS_REGION === 'wa';
    this.ready = ctx.blockConcurrencyWhile(async () => {
      this.version = await env.ASSETS.fetch('https://assets/version.json').then((r) => r.ok ? r.json() : null).then((v) => v?.version || 'dev').catch(() => 'dev');
      this.handle = createApp(this.db, { adminToken: env.CVAS_ADMIN_TOKEN, seed: wa ? (db) => seedWa(db, { preview: env.CVAS_PREVIEW === '1' }) : seed, media, version: this.version, passwords: !wa, mailer: workerMailer(env), testCodes: env.CVAS_PREVIEW === '1' && env.MAIL_TEST_CODES === '1' });
      if (wa) return seedWa(this.db, { preview: env.CVAS_PREVIEW === '1' });
      const n = this.db.prepare('SELECT COUNT(*) n FROM users').get().n;
      // Always refresh reference data (jurisdictions, rules, sources); sample people only on an empty database.
      await seed(this.db, { force: !n });
    });
  }
  async fetch(request) {
    await this.ready;
    return this.handle(request);
  }
}

const cmp = (a, b) => {
  const pa = String(a).split('.').map(Number);
  const pb = String(b).split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
  return 0;
};
const json = (obj) => new Response(JSON.stringify(obj), { headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });

async function otaCheck(request, env, ctx) {
  const body = await request.json().catch(() => ({}));
  const v = await env.ASSETS.fetch('https://assets/version.json').then((r) => r.json()).catch(() => null);
  const running = body.version_name === 'builtin' || !body.version_name ? body.version_build : body.version_name;
  // Remember which version each install runs (Settings shows it too; this is the developer's list).
  if (body.device_id) {
    const stub = env.CVAS_DB.get(env.CVAS_DB.idFromName(env.CVAS_REGION === 'wa' ? 'wa' : 'tx2026'));
    ctx.waitUntil(stub.fetch(new Request('https://do/api/ota/seen', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ deviceId: body.device_id, platform: body.platform, version: running, nativeVersion: body.version_build }),
    })).catch(() => {}));
  }
  if (!v?.bundle || !running || cmp(v.version, running) <= 0) return json({ kind: 'up_to_date', message: 'No new version available', error: 'no_new_version_available' });
  return json({ version: v.version, url: new URL('/' + v.bundle, request.url).href, checksum: v.checksum });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === '/api/ota/check' && request.method === 'POST') return otaCheck(request, env, ctx);
    if (url.pathname === '/api/ota/stats') return json({ ok: true });
    if (url.pathname.startsWith('/api/')) {
      const stub = env.CVAS_DB.get(env.CVAS_DB.idFromName(env.CVAS_REGION === 'wa' ? 'wa' : 'tx2026'));
      return stub.fetch(request);
    }
    return env.ASSETS.fetch(request);
  },
};
