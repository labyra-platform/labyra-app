// Makes the Ed25519 key pair of the Bench licences. Run once: node bench/tools/make-keys.mjs
// The private key goes to Secret Manager (firebase functions:secrets:set BENCH_LICENSE_KEY < bench-license-key.pem);
// the public key (32 bytes, base64) is built into the launcher with -ldflags "-X main.licPub=<it>".
import { generateKeyPairSync } from 'node:crypto';
import { writeFileSync } from 'node:fs';

const { privateKey, publicKey } = generateKeyPairSync('ed25519');
writeFileSync('bench-license-key.pem', privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
const raw = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('base64');
writeFileSync('bench-license-pub.txt', raw + '\n');
process.stdout.write('Private key: bench-license-key.pem (do not commit, delete after uploading)\nPublic key for the launcher: ' + raw + '\n');
