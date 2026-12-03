// Publishes a Labyra Bench release for the self-update of installed copies (bench-2, ADR-051).
//   node bench/tools/publish-update.mjs --key /mnt/d/labyra-bench/secrets/bench-update-key.pem \
//        --zip Labyra_Bench_Windows_v2.88.61_khong_nguon.zip --platform windows-amd64 \
//        [--installer Labyra_Bench_Windows_v2.88.61.exe] [--vi "..."] [--en "..."]
// then: firebase deploy --only hosting:bench
// Writes into bench/web (not committed):
//   update/<platform>/manifest.json  every file of the program folder: path, SHA-256, size; version from the zip name
//   update/<platform>/manifest.sig   base64 Ed25519 signature of the exact bytes of manifest.json
//   update/files/<sha256>            each file under its hash; files no manifest refers to any more are removed
//   download/Labyra_Bench_Windows.exe  the installer, when --installer is given (a stable name to link to)
// The folder nguon/ (source) is never published.
import { createHash, createPrivateKey, sign } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inflateRawSync } from 'node:zlib';

const PLATFORMS = ['windows-amd64', 'darwin-arm64', 'darwin-amd64', 'linux-amd64'];
let WEB = join(dirname(fileURLToPath(import.meta.url)), '..', 'web'); // --web elsewhere, for tests

function args(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i += 2) {
    if (!argv[i].startsWith('--') || argv[i + 1] === undefined) throw new Error('bad argument: ' + argv[i]);
    o[argv[i].slice(2)] = argv[i + 1];
  }
  return o;
}

// Reads every file of a zip (stored or deflated entries; what zip and Windows make). Returns [{name, data}].
export function readZip(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error('not a zip file');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const out = [];
  for (let k = 0; k < count; k++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('broken zip directory');
    const method = buf.readUInt16LE(p + 10), csize = buf.readUInt32LE(p + 20), size = buf.readUInt32LE(p + 24);
    const nlen = buf.readUInt16LE(p + 28), xlen = buf.readUInt16LE(p + 30), clen = buf.readUInt16LE(p + 32), local = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nlen);
    p += 46 + nlen + xlen + clen;
    if (name.endsWith('/')) continue;
    if (csize === 0xffffffff || local === 0xffffffff) throw new Error('zip64 is not supported: ' + name);
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const raw = buf.subarray(start, start + csize);
    const data = method === 0 ? Buffer.from(raw) : method === 8 ? inflateRawSync(raw) : null;
    if (!data || data.length !== size) throw new Error('cannot read ' + name);
    out.push({ name, data });
  }
  return out;
}

const sha = (b) => createHash('sha256').update(b).digest('hex');

export function buildManifest(entries, version, platform, notes) {
  const tops = new Set(entries.map((e) => e.name.split('/')[0]));
  const strip = tops.size === 1 && entries.every((e) => e.name.includes('/')); // Labyra_Bench/index.html -> index.html
  const files = [];
  const blobs = new Map();
  for (const e of entries) {
    const p = strip ? e.name.slice(e.name.indexOf('/') + 1) : e.name;
    if (p.startsWith('nguon/') || p.split('/').some((s) => s === '' || s === '.' || s === '..' || s.startsWith('.lb-update'))) continue;
    const h = sha(e.data);
    files.push({ p, h, n: e.data.length });
    blobs.set(h, e.data);
  }
  files.sort((a, b) => (a.p < b.p ? -1 : a.p > b.p ? 1 : 0));
  const m = { v: 1, version, platform, date: new Date().toISOString().slice(0, 10), files };
  if (notes.vi || notes.en) m.notes = Object.fromEntries(Object.entries(notes).filter(([, v]) => v));
  return { manifest: Buffer.from(JSON.stringify(m)), blobs };
}

function main() {
  const a = args(process.argv.slice(2));
  if (!a.key || !a.zip || !a.platform) throw new Error('need --key, --zip and --platform');
  if (a.web) WEB = a.web;
  if (!PLATFORMS.includes(a.platform)) throw new Error('platform must be one of ' + PLATFORMS.join(', '));
  const ver = (a.version || (a.zip.match(/_v(\d+(?:\.\d+)+)/) || [])[1] || '').trim();
  if (!/^\d+(\.\d+)+$/.test(ver)) throw new Error('version not found in the zip name; give --version');
  const key = createPrivateKey(readFileSync(a.key));
  const { manifest, blobs } = buildManifest(readZip(readFileSync(a.zip)), ver, a.platform, { vi: a.vi, en: a.en });
  const sig = sign(null, manifest, key).toString('base64');

  const up = join(WEB, 'update');
  mkdirSync(join(up, a.platform), { recursive: true });
  mkdirSync(join(up, 'files'), { recursive: true });
  let added = 0;
  for (const [h, b] of blobs) if (!existsSync(join(up, 'files', h))) { writeFileSync(join(up, 'files', h), b); added++; }
  writeFileSync(join(up, a.platform, 'manifest.json'), manifest);
  writeFileSync(join(up, a.platform, 'manifest.sig'), sig + '\n');

  const keep = new Set(); // hashes any published manifest still needs
  for (const pl of PLATFORMS) {
    const f = join(up, pl, 'manifest.json');
    if (existsSync(f)) for (const x of JSON.parse(readFileSync(f, 'utf8')).files) keep.add(x.h);
  }
  let removed = 0;
  for (const h of readdirSync(join(up, 'files'))) if (!keep.has(h)) { rmSync(join(up, 'files', h)); removed++; }

  if (a.installer) {
    mkdirSync(join(WEB, 'download'), { recursive: true });
    copyFileSync(a.installer, join(WEB, 'download', 'Labyra_Bench_Windows.exe'));
  }
  const mb = [...blobs.values()].reduce((s, b) => s + b.length, 0) / 1048576;
  process.stdout.write(`Labyra Bench ${ver} (${a.platform}): ${blobs.size} files, ${mb.toFixed(1)} MB; ${added} new, ${removed} old removed.\n` +
    (a.installer ? 'Installer: bench/web/download/Labyra_Bench_Windows.exe\n' : '') + 'Next: firebase deploy --only hosting:bench\n');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try { main(); } catch (e) { process.stderr.write('publish-update: ' + e.message + '\n'); process.exit(1); }
}
