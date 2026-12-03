// Gives, lists and removes plans granted by hand (bench_grants, ADR bench-3) from the command line.
//   node bench/tools/grant.mjs add a@hcmut.edu.vn b@gmail.com [--plan sv] [--until 2027-06-30] [--note "K25"]
//   node bench/tools/grant.mjs add --file sinhvien.txt [--note "K25"]     one email per line; lines starting with # are skipped
//   node bench/tools/grant.mjs list
//   node bench/tools/grant.mjs remove a@hcmut.edu.vn [...]
//   add --dry: show what would be written, write nothing
// Credentials: Google Application Default Credentials of an owner of the project, once per computer:
//   gcloud auth application-default login
// The emails go only to Firestore; nothing is written into the repository.
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';

const PROJECT = process.env.BENCH_PROJECT || 'labyra-app-dev';
const COL = 'bench_grants';
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const out = (line) => process.stdout.write(line + '\n'); // the repository allows console only in logger.ts

export function parse(argv) {
  const [cmd, ...rest] = argv;
  const o = { cmd, emails: [], plan: undefined, until: undefined, note: undefined, file: undefined, dry: false };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === '--dry') o.dry = true;
    else if (['--plan', '--until', '--note', '--file'].includes(a)) {
      if (rest[i + 1] === undefined) throw new Error(a + ' needs a value');
      o[a.slice(2)] = rest[++i];
    } else if (a.startsWith('--')) throw new Error('unknown option ' + a);
    else o.emails.push(a);
  }
  if (o.file) {
    for (const line of readFileSync(o.file, 'utf8').split(/\r?\n/)) {
      const t = line.trim();
      if (t && !t.startsWith('#')) o.emails.push(t.split(/[\s,;]+/)[0]);
    }
  }
  o.emails = [...new Set(o.emails.map((e) => e.trim().toLowerCase()))];
  const bad = o.emails.filter((e) => !EMAIL.test(e));
  if (bad.length) throw new Error('not an email: ' + bad.join(', '));
  if (o.plan !== undefined && !['sv', 'nc'].includes(o.plan)) throw new Error('--plan is sv or nc');
  if (o.until !== undefined && !(/^\d{4}-\d{2}-\d{2}$/.test(o.until) && Number.isFinite(Date.parse(o.until + 'T00:00:00Z')))) throw new Error('--until is YYYY-MM-DD');
  if (!['add', 'list', 'remove'].includes(cmd)) throw new Error('command is add, list or remove');
  if (cmd !== 'list' && !o.emails.length) throw new Error('no email given');
  return o;
}

export function docFor(o) {
  const d = { plan: o.plan || 'nc' };
  if (o.until) d.until = o.until;
  if (o.note) d.note = o.note;
  return d;
}

async function main() {
  const o = parse(process.argv.slice(2));
  if (o.cmd === 'add' && o.dry) {
    for (const e of o.emails) out(`${COL}/${e}  ${JSON.stringify(docFor(o))}`);
    out(`(dry run: ${o.emails.length} not written)`);
    return;
  }
  const require = createRequire(new URL('../functions/package.json', import.meta.url)); // firebase-admin of bench/functions
  const { initializeApp, applicationDefault } = require('firebase-admin/app');
  const { getFirestore, FieldValue } = require('firebase-admin/firestore');
  initializeApp({ credential: applicationDefault(), projectId: PROJECT });
  const db = getFirestore();
  if (o.cmd === 'list') {
    const snap = await db.collection(COL).get();
    const rows = snap.docs.map((d) => ({ email: d.id, ...d.data() })).toSorted((a, b) => a.email.localeCompare(b.email));
    for (const r of rows) out(`${r.email}\t${r.plan || 'nc'}\t${r.until || 'không hết hạn'}\t${r.note || ''}`);
    out(`Tổng: ${rows.length}`);
  } else if (o.cmd === 'add') {
    const batch = db.batch();
    for (const e of o.emails) batch.set(db.collection(COL).doc(e), { ...docFor(o), ...(o.until ? {} : { until: FieldValue.delete() }), addedAt: new Date().toISOString() }, { merge: true });
    await batch.commit();
    out(`Đã cấp gói ${docFor(o).plan}${o.until ? ' đến hết ' + o.until : ', không hết hạn'} cho ${o.emails.length} tài khoản.`);
  } else {
    const batch = db.batch();
    for (const e of o.emails) batch.delete(db.collection(COL).doc(e));
    await batch.commit();
    out(`Đã xoá ${o.emails.length} tài khoản khỏi danh sách.`);
  }
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop())) {
  main().catch((e) => {
    const m = String(e && e.message || e);
    process.stderr.write('grant: ' + m + (/credential|default credentials|invalid_grant|PERMISSION_DENIED|7 /i.test(m) ? '\nChạy một lần: gcloud auth application-default login (bằng tài khoản chủ dự án)' : '') + '\n');
    process.exit(1);
  });
}
