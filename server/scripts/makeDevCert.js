/**
 * Creates the self-signed certificate used by the secure (https) listener.
 *
 * Why this exists: a browser only hands out screen capture — navigator.mediaDevices
 * .getDisplayMedia — on a secure address: https, or http on localhost. A faculty laptop
 * opened by its LAN IP (the address the classroom display also uses) therefore cannot cast
 * at all, and no code inside the app can change that rule. One certificate makes every
 * address of this machine secure, so the cast button works whichever address the teacher
 * typed. The certificate is self-signed, so the browser warns once — "Advanced" → "Proceed".
 * A real deployment runs behind proper https and does not need these files at all.
 *
 * Usage:  node server/scripts/makeDevCert.js
 * Re-run it whenever the laptop is given a new IP address (the IP is inside the certificate).
 * The private key stays on this machine and is git-ignored (server/certs/).
 */
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const certDir = path.join(__dirname, '..', 'certs');
const keyFile = path.join(certDir, 'nexora-dev.key');
const crtFile = path.join(certDir, 'nexora-dev.crt');
const VALID_DAYS = 825; // Chrome's ceiling for a privately trusted certificate

const lanIps = () =>
  Object.values(os.networkInterfaces())
    .flatMap((list) => list || [])
    .filter((n) => n.family === 'IPv4' && !n.internal)
    .map((n) => n.address);

/** Everything a teacher might type in the address bar of this machine. */
function subjectAltNames() {
  const names = ['DNS:localhost', 'IP:127.0.0.1', 'IP:::1'];
  const host = (os.hostname() || '').split('.')[0];
  if (host && host.toLowerCase() !== 'localhost') names.push(`DNS:${host}`);
  for (const ip of lanIps()) names.push(`IP:${ip}`);
  return [...new Set(names)];
}

/** True when an existing certificate still names this IP and is not about to expire. */
function stillUsable(file) {
  try {
    execFileSync('openssl', ['x509', '-in', file, '-noout', '-checkend', String(30 * 86400)], { stdio: 'ignore' });
    const ext = execFileSync('openssl', ['x509', '-in', file, '-noout', '-ext', 'subjectAltName'], { encoding: 'utf8' });
    return lanIps().some((ip) => ext.includes(ip));
  } catch {
    return false;
  }
}

function main() {
  if (fs.existsSync(keyFile) && fs.existsSync(crtFile) && stillUsable(crtFile)) {
    console.log(`✅ Certificate already covers this machine: ${crtFile}`);
    console.log('   Re-run with --force after the machine gets a new IP address.');
    return;
  }
  fs.mkdirSync(certDir, { recursive: true });
  const san = subjectAltNames();
  console.log(`Creating a self-signed certificate for: ${san.join(', ')}`);
  execFileSync(
    'openssl',
    [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
      '-keyout', keyFile,
      '-out', crtFile,
      '-days', String(VALID_DAYS),
      '-subj', '/CN=Nexora Smart Cast (local)',
      '-addext', `subjectAltName=${san.join(',')}`,
      '-addext', 'keyUsage=critical,digitalSignature,keyEncipherment',
      '-addext', 'extendedKeyUsage=serverAuth',
    ],
    { stdio: 'ignore' }
  );
  fs.chmodSync(keyFile, 0o600);
  console.log(`✅ Written: ${crtFile}`);
  console.log('   The server picks it up on the next start — no other setup needed.');
}

if (process.argv.includes('--force')) fs.rmSync(crtFile, { force: true });
main();
