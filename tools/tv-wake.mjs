#!/usr/bin/env node
/*
 * Switch an LG webOS television on or off from a PC on the campus network — no remote.
 *
 * WHY THIS EXISTS. A set in its own standby (mains live, red LED) has no running app, so a command from
 * the website has nobody to receive it: only a machine already inside the campus network can reach it.
 * The LG's own "TV Web App Manager" on port 3000 does answer while the panel sleeps — that is the whole
 * route, and SPEC 5m keeps the design. What is in Screen Management today ("Standby/Resume") is not
 * this: it only writes the row (server/routes/control.js:55-57).
 *
 * Run it from a PC on the campus network, with the TV's address:
 *
 *      node tools/tv-wake.mjs 10.40.24.70 scan      what kind of box is this? any of them answer at all?
 *      node tools/tv-wake.mjs 10.40.24.70 check     what is this set, does :3000 answer, do we trust each other
 *      node tools/tv-wake.mjs 10.40.24.70 pair       say hello and let the TV approve us (watch the screen)
 *      node tools/tv-wake.mjs 10.40.24.70 on         switch it on   ← run this with the red LED on
 *      node tools/tv-wake.mjs 10.40.24.70 off        put it to standby
 *      node tools/tv-wake.mjs 10.40.24.70 info       model, webOS version, services it will answer to
 *
 * `on` while the set is asleep is the test that matters: if that works, wake-on-LAN works on this
 * firmware and the CMS button can be built. If it does not, the printed reason says what to change, and
 * the button is not built until it is settled. Nothing here is installed on the TV and nothing is
 * deleted: it is one incoming connection, the same kind the phone remote app uses.
 *
 * The certificate we present is ours, generated once into %USERPROFILE%\.dypiu (or $NEXORA_TV_KEY_DIR)
 * with openssl, and never goes into git or into chat — same rule as a device token.
 */

import fs from 'fs';
import os from 'os';
import net from 'net';
import path from 'path';
import { spawnSync } from 'child_process';
import WebSocket from 'ws';

const KEY_DIR = process.env.NEXORA_TV_KEY_DIR || path.join(os.homedir(), '.dypiu');
const CERT_FILE = path.join(KEY_DIR, 'wake-client.pem');
const KEY_FILE = path.join(KEY_DIR, 'wake-client.key');

/* The manager remembers the app id, not the certificate, when it decides whether it has already said
   "Allow" to us. LG's own remote-control tools use this id, and some firmware has it pre-approved, so
   a paired phone means a paired controller. Override with NEXORA_TV_APP_ID if a set rejects it. */
const APP_ID = process.env.NEXORA_TV_APP_ID || 'com.lge.webos.sdk';
const PORT = Number(process.env.NEXORA_TV_PORT || 3000);

const ON_COMMANDS = ['system://power/on', 'system://wake', 'com.webos.service.tvpower/power/turnOnPower'];
const OFF_COMMANDS = ['system://power/standby', 'system://standby', 'com.webos.service.tvpower/power/turnOffPower'];

const [ip, actionIn = 'check'] = process.argv.slice(2);
const action = String(actionIn).toLowerCase();

function say(...parts) { console.log(parts.join(' ')); }
function fail(reason, ...fixes) {
  say('');
  say('CANNOT DO IT:', reason);
  for (const f of fixes) say('  •', f);
  say('');
  process.exit(1);
}

function ownIp() {
  for (const list of Object.values(os.networkInterfaces())) {
    for (const it of list || []) if (it.family === 'IPv4' && !it.internal) return it.address;
  }
  return '0.0.0.0';
}

/**
 * Our own controller certificate, made once with openssl.
 *
 * Nothing to download and nothing to install: Git for Windows (and any Linux box) already has openssl,
 * and a self-signed client certificate is exactly what the TV wants — LG's own keygen makes the same
 * thing. `clientAuth` is set because some firmware ignores a certificate that cannot act as a client.
 */
function ensureCertificate() {
  if (fs.existsSync(CERT_FILE) && fs.existsSync(KEY_FILE)) return true;
  fs.mkdirSync(KEY_DIR, { recursive: true });
  const r = spawnSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', KEY_FILE, '-out', CERT_FILE, '-days', '3650',
    '-subj', '/CN=Nexora Smart Cast Controller',
    '-addext', 'basicConstraints=critical,CA:FALSE',
    '-addext', 'extendedKeyUsage=clientAuth',
  ], { encoding: 'utf8' });
  if (r.error || r.status !== 0) {
    fail(
      'no certificate yet and openssl could not make one.',
      r.error ? `openssl did not run: ${r.error.message}` : (r.stderr || '').trim(),
      `Install openssl, or put a client certificate and key at\n    ${CERT_FILE}\n    ${KEY_FILE}\n  and run it again.`
    );
  }
  say(`made a controller certificate in ${KEY_DIR}`);
  return true;
}

/** Is anything at all listening on the manager port? Answers while the panel sleeps, if wake-on-LAN is on. */
function portOpen(host, port, ms = 4000) {
  return new Promise((resolve) => {
    const sock = net.connect({ host, port, timeout: ms });
    const done = (v) => { sock.destroy(); resolve(v); };
    sock.setTimeout(ms);
    sock.once('connect', () => done(true));
    sock.once('timeout', () => done(false));
    sock.once('error', () => done(false));
  });
}

/**
 * One conversation with the set's own TV Web App Manager.
 *
 * The manager speaks its own thin protocol: every message is `@c:N <json>` out and `@d:N <json>` in
 * (the same dialect the LG phone remote uses). We register with our certificate, say hello to learn
 * which services this firmware answers to, then make requests. Message order is what matters, so this
 * keeps one socket and reads everything into a list.
 */
class TvManager {
  constructor(host) {
    this.host = host;
    this.seq = 0;
    this.inbox = [];
    this.ws = null;
  }

  connect() {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`wss://${this.host}:${PORT}/com/lgnova.dll`, {
        cert: fs.readFileSync(CERT_FILE),
        key: fs.readFileSync(KEY_FILE),
        /* The manager's server certificate is made by the set itself and signed by nobody, so the
           usual browser-style check can only ever fail. We are on the campus network, talking to one
           address we typed, which is the same trust the phone remote assumes. */
        rejectUnauthorized: false,
        handshakeTimeout: 12000,
        /* Older webOS builds finish the handshake with a cipher OpenSSL 3 switches off by default.
           This is a LAN link to a television, not a route across the internet. */
        ciphers: 'DEFAULT:@SECLEVEL=0',
        timeout: 14000,
      });
      this.ws = ws;
      ws.on('open', () => resolve());
      ws.on('message', (buf) => {
        const text = buf.toString('utf8').replace(/^@d:\d+\s*/, '');
        try { this.inbox.push(JSON.parse(text)); } catch { this.inbox.push({ raw: text }); }
      });
      ws.on('error', (err) => reject(err));
      ws.on('timeout', () => { ws.terminate(); reject(new Error('the set stopped answering during the handshake')); });
    });
  }

  send(payload) {
    this.ws.send(`@c:${++this.seq} ${JSON.stringify(payload)}`);
  }

  /** Wait for a message that the predicate accepts; false when none arrives in time. */
  async expect(when, ms = 7000) {
    const until = Date.now() + ms;
    let seen = 0;
    while (Date.now() < until) {
      if (this.inbox.length > seen) {
        seen = this.inbox.length;
        const hit = this.inbox.find(when);
        if (hit) return hit;
      }
      await new Promise((r) => setTimeout(r, 120));
    }
    return false;
  }

  /** Ask for something and report the answer honestly, including a refusal. */
  async request(uri, payload = {}) {
    const before = this.inbox.length;
    this.send({ type: 'request', uri, payload });
    const answer = await this.expect((m) => m.uri === uri && this.inbox.indexOf(m) >= before, 8000);
    if (!answer) return { ok: false, reason: 'no answer' };
    const p = answer.payload || answer;
    if (p.return === false) return { ok: false, reason: p.errorText || p.errorCode || 'the set said no', raw: p };
    return { ok: true, raw: p };
  }

  close() { try { this.ws && this.ws.close(); } catch { /* already gone */ } }
}

/** Register, then hello. Everything after this depends on both having worked. */
async function handshake(tv) {
  tv.send({
    type: 'register',
    'client-key-info': {
      'manager-ver': '1.0',
      'client-id': APP_ID,
      'app-id': APP_ID,
      'manager-ip': ownIp(),
      'app-ip': ownIp(),
      'device-name': 'Nexora Smart Cast',
    },
  });
  const reg = await tv.expect((m) => JSON.stringify(m).includes('client-key-info') || m.type === 'register', 9000);
  const regText = JSON.stringify(reg || {}).toLowerCase();
  if (!reg) say('the set accepted the connection but never answered the registration — see the notes below.');
  else if (regText.includes('denied') || regText.includes('reject') || regText.includes('refus')) {
    fail(
      'the set refused us.',
      'Look at the television: some firmware shows a box asking "Allow remote control?" — choose Allow with the remote, once.',
      'If no box appeared: Settings → General → Mobile TV On (called "Turn on via mobile device" on some models) must be ON.',
      'A commercial/professional display keeps the same switch under the plug-in settings, and it is off by default.'
    );
  } else say('the set knows us.');

  tv.send({ type: 'hello' });
  const hello = await tv.expect((m) => JSON.stringify(m).includes('service_list'), 9000);
  if (!hello) { say('no service list — this firmware answers in a form this tool does not know yet.'); return []; }
  let list = [];
  try {
    const payload = typeof hello.payload === 'string' ? JSON.parse(hello.payload) : hello.payload;
    list = (payload && payload.service_list) || [];
  } catch { /* a hello we could not unpack; the list stays empty and the request attempts tell the truth */ }
  return Array.isArray(list) ? list : [];
}

const POWER_HINTS = [
  'the set is switched off at the wall, not on standby — nothing on the network can answer that',
  'wake-on-LAN is off: Settings → General → (Mobile Connect / Turn on via mobile device) → ON',
  'the set and this PC are not on the same network, or the address moved (DHCP gives a new one daily on some campus switches — check the TV\'s own network screen)',
];

/* Every way a display on the LAN can answer us, and what each one proves. Used by `scan`, which is the
   mode for a set that is not an LG webOS television — an Android projector or TV answers none of the webOS
   ports, and the honest verdict matters more here than the attempt: an Android box has no factory service
   that switches hardware on from standby, so a room full of them needs a different plan (SPEC 5m). */
const LAN_DOORS = [
  { port: 3000, family: 'LG webOS', means: 'the set\'s own manager — this one answers even while the panel sleeps, if wake-on-LAN is on' },
  { port: 5555, family: 'Android (ADB over network)', means: 'debugging is open on the network; we can keep it awake and check whether it survives sleep' },
  { port: 555, family: 'Android (ADB, older)', means: 'same as above on older Android builds' },
  { port: 8008, family: 'Google Cast', means: 'a Cast receiver is running; it proves the box is awake and on this network, it cannot switch power' },
];

async function scan(host) {
  say('knocking on every port a display might answer from:\n');
  const results = await parallelWith(LAN_DOORS.map((d) => () => portOpen(host, d.port, 2500).then((open) => ({ ...d, open }))));
  const open = results.filter((r) => r.open);
  for (const r of results) say(`  ${r.open ? 'answers' : 'silent '}  :${String(r.port).padEnd(5)} ${r.family}`);
  say('');
  if (open.some((r) => r.port === 3000)) {
    say('this set has the LG manager. it can be switched on and off over the network:');
    say('  node tools/tv-wake.mjs ' + host + ' check');
    return;
  }
  if (open.length === 0) {
    fail(
      'nothing on this address answers us, so it cannot be reached from the network at all.',
      'is it switched on right now? test it while it is ON first — that tells us whether the address is right',
      'an Android projector in its own standby usually drops the network completely, which is the answer we need to hear before anything is built',
      ...POWER_HINTS.slice(1)
    );
  }
  say('what answers here is Android / Cast, not the LG manager. that means:');
  say('  • this box CAN be reached while it is awake, so it can be told to stay awake, and');
  say('  • it cannot be switched ON from its own standby by anything on the network — no factory service');
  say('    does that on Android. Those rooms need a route that does not go through the box:');
  say('      - an IR blaster in the room (the same trick a remote does, driven from the desktop app), or');
  say('      - a Wi-Fi smart plug on the projector\'s mains lead, together with the projector\'s own');
  say('        "power on when power is restored" / "AC power on" setting, which most projectors have.');
  say('    The second is usually the right one for a projector, and it is a few hundred rupees a room.');
  if (open.some((r) => r.family.startsWith('Android'))) {
    say('');
    say('ADB is open, so one more test is possible with the Android SDK tool on the laptop (not installed here yet):');
    say('  adb connect ' + host + ':5555   then   adb shell input keyevent 224   (this toggles the screen)');
    say('and the useful question: does :5555 still answer after the projector goes to sleep? if it does, we');
    say('can at least stop the sleep and wake the picture, even if the lamp itself still needs the plug.');
  }
}

function parallelWith(thunks) { return Promise.all(thunks.map((t) => t())); }

async function main() {
  if (!ip || !/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) {
    fail('no television address given.', 'Use: node tools/tv-wake.mjs <tv-ip> [check|info|pair|on|off]', 'The address is on the set itself: Settings → General → About this TV → Network Connection.');
  }
  if (!['check', 'info', 'pair', 'on', 'off', 'sleep', 'scan'].includes(action)) {
    fail(`"${action}" is not something this tool does.`, 'Use scan, check, info, pair, on or off.');
  }
  const want = action === 'off' || action === 'sleep' ? 'off' : action;

  say(`display     ${ip}`);
  say(`from        ${ownIp()}\n`);
  if (want === 'scan') return scan(ip);
  say(`manager     port ${PORT}\n`);

  if (!(await portOpen(ip, PORT))) {
    fail(
      want === 'on'
        ? 'nothing is answering on that address right now, so the set could not be woken.'
        : 'nothing is answering on that address, so the set cannot be reached.',
      ...POWER_HINTS,
      want === 'on'
        ? 'If the LED is red and this still fails after turning the mobile-on setting ON, this firmware does not wake over the network — the CMS button would not work either, and that is worth knowing before it is built.'
        : 'Is the set on? Check the address again.'
    );
  }
  say('the manager port answers. that already tells us something: a set that answers here while asleep is a set that can be woken.');

  ensureCertificate();
  const tv = new TvManager(ip);
  try {
    await tv.connect();
  } catch (err) {
    const text = String(err && err.message || err);
    fail(
      `the port is open but the secure connection failed: ${text}`,
      /wrong version|no protocols|record_header|unknown protocol/i.test(text)
        ? 'whatever answered on that port was not the set\'s manager — recheck the address on the TV\'s own network screen.'
        : /certificate|EVT|handshake|alert/i.test(text)
          ? 'the set did not accept our certificate. run: node tools/tv-wake.mjs ' + ip + ' pair, and watch the screen for the Allow box.'
          : 'some firmware needs an older TLS version; try again with the set switched on and tell us what this printed.',
      ...POWER_HINTS
    );
  }

  try {
    say('saying hello…');
    const services = await handshake(tv);
    if (services.length) {
      const power = services.filter((s) => /power|standby|wake|adapter|deviceinfo/i.test(String(s)));
      say(`this set answers to ${services.length} services` + (power.length ? `, of them power-related: ${power.join(', ')}` : ' — none of them look like power control.'));
    }

    if (want === 'pair') {
      say('we are introduced. if the set showed a box asking to allow remote control, choose Allow now.');
      say('after that run the command you actually want: on, or off.');
      return;
    }

    if (want === 'check' || want === 'info') {
      const info = await tv.request('com.webos.service.adapter/getsdkdeviceinfo');
      if (info.ok) {
        const p = info.raw || {};
        say('');
        say(`model        ${p.modelName || p.sdkVersion ? p.modelName || '?' : '?'}`);
        say(`webOS        ${p.osVersion || p.firmwareVersion || p.softwareVersion || '?'}`);
        say(`sdk          ${p.sdkVersion || '?'}`);
        say(`ready to     ${p.ready ? 'answer commands' : 'unknown'}`);
      } else {
        say('');
        say(`model not reported (${info.reason}) — the hello list above is what we know.`);
      }
      const power = await tv.request('com.webos.service.tvpower/power/getPowerState');
      if (power.ok) say(`power state  ${JSON.stringify(power.raw).slice(0, 300)}`);
      say('');
      say('next: node tools/tv-wake.mjs ' + ip + ' off   then, with the red LED on:   node tools/tv-wake.mjs ' + ip + ' on');
      return;
    }

    const candidates = want === 'on' ? ON_COMMANDS : OFF_COMMANDS;
    for (const uri of candidates) {
      say(`trying ${uri} …`);
      const r = await tv.request(uri);
      if (r.ok) {
        say('');
        say(want === 'on'
          ? 'SENT. the set should be coming on now — look at it. if the panel stayed dark, the command reached the manager but this firmware wakes only the tuner, which we need to know: tell us and write down the model.'
          : 'SENT. the set should be going to standby now.');
        return;
      }
      say(`  ${r.reason}`);
    }
    fail(
      `this set would not take the ${want} command.`,
      services.length ? 'it answered our hello but none of the power services it lists accepted the command — send us the service list printed above.' : 'it answered the connection but not the hello; send us everything this printed.',
      'Meanwhile: the phone remote app works on these sets, so the route exists; we just have not found the right words for this firmware yet.'
    );
  } finally {
    tv.close();
  }
}

main().catch((err) => fail(`unexpected: ${(err && err.message) || err}`, 'send us exactly what this printed.'));
