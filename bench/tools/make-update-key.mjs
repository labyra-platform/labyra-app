// Makes the Ed25519 key pair that signs Labyra Bench updates. Run ONCE, in a folder you keep (not the repository):
//   node ~/labyra/labyra-app/bench/tools/make-update-key.mjs
// Unlike the licence key, this private key stays on your computer: publish-update.mjs needs it for every release.
// Keep a copy somewhere safe (a password manager, a USB stick). If it is lost, installed copies can no longer be updated
// automatically and every user must install by hand once. The public key (32 bytes, base64) goes into the launcher (main.updPub).
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';

const file = 'bench-update-key.pem';
if (existsSync(file)) {
  process.stderr.write(file + ' already exists here. It is the key installed copies trust: keep it, do not make a new one.\n');
  process.exit(1);
}
const { privateKey, publicKey } = generateKeyPairSync('ed25519');
writeFileSync(file, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
const raw = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('base64');
writeFileSync('bench-update-pub.txt', raw + '\n');
process.stdout.write('Private key: ' + file + ' (keep it, back it up, never commit it)\nPublic key for the launcher: ' + raw + '\n');
