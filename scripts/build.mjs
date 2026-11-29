#!/usr/bin/env node
// Build web/ -> www/: one inlined index.html (CSS + JS), static files, the service worker,
// www/version.json and the live-update bundle www/ota/<version>.zip for the phone app.
//
//   node scripts/build.mjs            version 2.0.<commit count>
//   VERSION=2.0.99 node scripts/build.mjs
//
// What the app (web/app.js) does with this:
// - Build constants: __VERSION__, __BUILT_AT__ (ISO), __COMMIT__ (short sha). Guard with typeof in dev.
// - Web: register '/sw.js' only when not native (!window.Capacitor?.isNativePlatform?.()). The SW never
//   reloads the page; a new version is used on the next open. Calling reg.update() on visibilitychange
//   (visible) makes long-lived tabs notice new deploys sooner.
// - Native: call CapacitorUpdater.notifyAppReady() early at boot (within appReadyTimeout, 10 s), or the
//   plugin rolls the bundle back to the previous one. CapacitorUpdater.current() gives
//   { bundle: { version }, native }: bundle.version is 'builtin' for the APK's own copy, then show
//   `native` (the APK's versionName, which equals the build version) instead.
// - POST /api/v2/device { deviceId, platform, version, nativeVersion } once per launch.
//   The plugin also reports each update check (device_id = CapacitorUpdater.getDeviceId()).
import { build, transform } from 'esbuild';
import { execSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32, deflateRawSync } from 'node:zlib';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const web = join(root, 'web');
const out = join(root, 'www');
const git = (cmd) => { try { return execSync(`git ${cmd}`, { cwd: root, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim(); } catch { return ''; } };

const version = process.env.VERSION || `2.0.${git('rev-list --count HEAD') || 0}`;
if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`version must be x.y.z, got ${version}`);
const commit = git('rev-parse --short HEAD') || 'unknown';
const builtAt = new Date().toISOString();

rmSync(out, { recursive: true, force: true });
mkdirSync(join(out, 'ota'), { recursive: true });

// 1. Static files first (icons, manifest), so the HTML build can't be overwritten by them.
if (existsSync(join(web, 'static'))) cpSync(join(web, 'static'), out, { recursive: true });

// 2. JS and CSS, minified, inlined into index.html.
const define = { __VERSION__: JSON.stringify(version), __BUILT_AT__: JSON.stringify(builtAt), __COMMIT__: JSON.stringify(commit) };
const js = (await build({
  entryPoints: [join(web, 'app.js')], bundle: true, minify: true, format: 'esm', target: ['es2020', 'chrome90', 'safari14'],
  define, write: false, legalComments: 'none',
})).outputFiles[0].text;
const css = (await transform(readFileSync(join(web, 'styles.css'), 'utf8'), { loader: 'css', minify: true, target: ['chrome90', 'safari14'] })).code;

let html = readFileSync(join(web, 'index.html'), 'utf8').replace(/>\s*\n\s*</g, '><'); // drop whitespace between tags
const safeJs = js.replace(/<\/script/gi, '<\\/script');
const safeCss = css.replace(/<\/style/gi, '<\\/style');
html = html.replace(/[ \t]*<link[^>]+rel=["']stylesheet["'][^>]*href=["']\.?\/?styles\.css["'][^>]*>/i, () => `<style>${safeCss.trim()}</style>`);
html = html.replace(/[ \t]*<script[^>]+src=["']\.?\/?app\.js["'][^>]*><\/script>/i, () => `<script type="module">${safeJs.trim()}</script>`);
if (!html.includes(safeJs.trim())) throw new Error('web/index.html needs <script type="module" src="app.js"></script>');
if (!html.includes('<style>')) throw new Error('web/index.html needs <link rel="stylesheet" href="styles.css">');
writeFileSync(join(out, 'index.html'), html);

// 3. Service worker (web only): version-named cache of the app shell.
// Precache the page plus the small files; the big PNG icons (install prompt, home screen) cache on first use.
const shell = ['/', ...readdirSync(out).filter((f) => f !== 'index.html' && !/-512\.png$/.test(f) && statSync(join(out, f)).isFile()).map((f) => `/${f}`)];
if (existsSync(join(web, 'sw.js'))) {
  const sw = readFileSync(join(web, 'sw.js'), 'utf8').replaceAll('__VERSION__', version).replaceAll('__SHELL__', JSON.stringify(shell));
  writeFileSync(join(out, 'sw.js'), (await transform(sw, { minify: true, target: 'es2020' })).code);
}

// 4. Live-update bundle for the phone app: the page and the small web files. Not the PNG icons (the native
//    app has its own launcher icons), sw.js, ota/, version.json or _headers. index.html sits at the zip root.
const files = [];
const walk = (dir) => readdirSync(dir).sort().forEach((f) => {
  const p = join(dir, f);
  const rel = relative(out, p).split('\\').join('/');
  if (['ota', 'version.json', '_headers', 'sw.js'].includes(rel) || rel.endsWith('.png')) return;
  statSync(p).isDirectory() ? walk(p) : files.push(rel);
});
walk(out);
const zip = makeZip(files.map((name) => ({ name, data: readFileSync(join(out, name)) })));
const bundle = `ota/${version}.zip`;
writeFileSync(join(out, bundle), zip);
const checksum = createHash('sha256').update(zip).digest('hex');
writeFileSync(join(out, 'version.json'), JSON.stringify({ version, commit, builtAt, bundle, checksum }, null, 2) + '\n');

// 5. Cache headers for Workers Assets (not in the bundle).
writeFileSync(join(out, '_headers'), [
  '/version.json', '  Cache-Control: no-store',
  '/sw.js', '  Cache-Control: no-cache',
  '/ota/*', '  Cache-Control: public, max-age=31536000, immutable',
  '/', '  Cache-Control: no-cache',
  '/index.html', '  Cache-Control: no-cache', '',
].join('\n'));

const kb = (n) => `${(n / 1024).toFixed(1)} KB`;
const gz = (b) => deflateRawSync(b, { level: 9 }).length;
const htmlBuf = Buffer.from(html);
console.log(`Minute Man ${version} (${commit}, ${builtAt})`);
console.log(`  index.html  ${kb(htmlBuf.length)} raw, ~${kb(gz(htmlBuf))} gzip  (js ${kb(js.length)}, css ${kb(css.length)})`);
console.log(`  ${bundle}  ${kb(zip.length)}, ${files.length} files, sha256 ${checksum.slice(0, 12)}…`);
if (htmlBuf.length > 60 * 1024) console.warn(`  warning: index.html is over the 60 KB target`);

// Minimal zip writer (deflate, no directory entries, fixed timestamps so equal input gives an equal zip).
function makeZip(entries) {
  const local = [], central = [];
  let offset = 0;
  const DOS_TIME = 0, DOS_DATE = (2026 - 1980) << 9 | 1 << 5 | 1; // 2026-01-01 00:00
  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const comp = deflateRawSync(data, { level: 9 });
    const crc = crc32(data) >>> 0;
    const h = Buffer.alloc(30);
    h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(20, 4); h.writeUInt16LE(0x0800, 6); h.writeUInt16LE(8, 8);
    h.writeUInt16LE(DOS_TIME, 10); h.writeUInt16LE(DOS_DATE, 12); h.writeUInt32LE(crc, 14);
    h.writeUInt32LE(comp.length, 18); h.writeUInt32LE(data.length, 22); h.writeUInt16LE(nameBuf.length, 26); h.writeUInt16LE(0, 28);
    local.push(h, nameBuf, comp);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(0x0800, 8); c.writeUInt16LE(8, 10);
    c.writeUInt16LE(DOS_TIME, 12); c.writeUInt16LE(DOS_DATE, 14); c.writeUInt32LE(crc, 16); c.writeUInt32LE(comp.length, 20);
    c.writeUInt32LE(data.length, 24); c.writeUInt16LE(nameBuf.length, 28); c.writeUInt32LE(offset, 42);
    central.push(c, nameBuf);
    offset += 30 + nameBuf.length + comp.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, cd, end]);
}
