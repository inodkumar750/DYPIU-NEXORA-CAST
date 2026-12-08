import { config } from './config.js';
import express from 'express';
import cors from 'cors';
import fs from 'fs';
import https from 'https';
import path from 'path';
import { fileURLToPath } from 'url';

import screensRouter from './routes/screens.js';
import mediaRouter from './routes/media.js';
import playlistsRouter from './routes/playlists.js';
import campaignsRouter from './routes/campaigns.js';
import groupsRouter from './routes/groups.js';
import publishingRouter from './routes/publishing.js';
import usersRouter from './routes/users.js';
import authRouter from './routes/auth.js';
import settingsRouter from './routes/settings.js';
import deviceRouter from './routes/device.js';
import adminRouter from './routes/admin.js';
import controlRouter from './routes/control.js';
import noticesRouter from './routes/notices.js';
import castingRouter from './routes/casting.js';
import { attachCastSignaling } from './services/castSignaling.js';
import { pool, checkDb } from './db.js';
import { runMigrations } from './migrations/index.js';
import { bootstrapUsers } from './services/bootstrap.js';
import { startBackgroundJobs } from './services/monitor.js';
import { auditMutations } from './services/audit.js';
import { authRequired, requireConsoleAccess } from './middleware/auth.js';
import { errorHandler } from './utils/http.js';
import { lanIp } from './utils/network.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const distDir = path.join(__dirname, '..', 'dist');
const publicDir = path.join(__dirname, '..', 'public');

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 'loopback, linklocal, uniquelocal');

// ── Security headers ─────────────────────────────────────────────
app.use((req, res, next) => {
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('Referrer-Policy', 'same-origin');
  next();
});

// ── CORS ─────────────────────────────────────────────────────────
// TV endpoints: the webOS app page runs from file:// (Origin "null"), and these routes use device keys, not cookies.
const deviceCors = cors({
  origin: true,
  methods: ['GET', 'POST', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'X-Device-Key', 'X-Screen-Id', 'If-None-Match'],
  exposedHeaders: ['ETag'],
});
// Admin API: same-host (any port) + explicit allow-list. No more "*".
const adminCors = cors({
    origin(origin, cb) {
      if (!origin) return cb(null, true); // native apps, curl, same-origin
      if (config.corsOrigins.includes(origin)) return cb(null, true);
      try {
        // The CMS (port 3000) and the API (port 5000) run on the same machine/host name.
        const u = new URL(origin);
        if (config.corsOrigins.length === 0 || config.corsOrigins.includes('*')) return cb(null, true);
        return cb(null, config.corsOrigins.some((o) => new URL(o).hostname === u.hostname));
      } catch {
        return cb(null, false);
      }
    },
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Device-Key', 'X-Screen-Id', 'If-None-Match'],
    exposedHeaders: ['ETag'],
});
app.use((req, res, next) => (req.path.startsWith('/api/v1/device') ? deviceCors : adminCors)(req, res, next));

app.use(express.json({ limit: '1mb' }));

// ── Static media ─────────────────────────────────────────────────
// Uploads: cached for TVs, but forced to download/sandbox so an uploaded file can never run script in the CMS origin.
app.use(
  '/uploads',
  express.static(path.join(__dirname, 'uploads'), {
    maxAge: '30d',
    etag: true,
    lastModified: true,
    setHeaders(res) {
      res.set('Content-Security-Policy', "default-src 'none'; img-src 'self'; media-src 'self'; sandbox");
      res.set('X-Content-Type-Options', 'nosniff');
    },
  })
);
app.use('/src/assets', express.static(path.join(__dirname, '..', 'src', 'assets'), { maxAge: '30d' }));

// APK / IPK / logos (the TV app + webOS reachability probe use these)
app.get('/CampusCast-TV.apk', (req, res) => res.redirect(301, '/NEXORA-TV.apk')); // legacy link
app.get('/NEXORA-TV.apk', (req, res) => {
  const file = path.join(publicDir, 'NEXORA-TV.apk');
  if (!fs.existsSync(file)) return res.status(404).json({ success: false, error: 'APK not found on server.' });
  res.download(file, 'NEXORA-TV.apk');
});

// DYPIU OS screen for the TVs: a git clone of github.com/YashKrTripathi/DYPIUOS (see deploy/setup-os.sh).
// `git pull` there goes live on the next TV load, with no Docker rebuild and no reinstall on the TVs.
const osDir = process.env.DYPIUOS_DIR || path.join(__dirname, '..', 'dypiuos');
app.use(
  '/os',
  (req, res, next) => {
    if (!fs.existsSync(path.join(osDir, 'index.html'))) return res.status(503).type('text').send('DYPIU OS files are not installed on this server (run deploy/setup-os.sh).');
    next();
  },
  express.static(osDir, {
    index: 'index.html',
    etag: true,
    lastModified: true,
    dotfiles: 'ignore',
    setHeaders(res, file) {
      res.set('Cache-Control', 'no-cache'); // always revalidate by ETag: a changed boot.mp4 or UI file reaches TVs at once, unchanged files cost a 304
    },
  })
);

// Raspberry Pi boards fetch their kiosk files here (install / "Check for updates" in DYPIU OS): GET /pi/<file>
app.use(
  '/pi',
  express.static(path.join(__dirname, '..', 'deploy', 'raspberry-pi'), {
    index: false,
    dotfiles: 'ignore',
    setHeaders(res) {
      res.set('Cache-Control', 'no-cache');
    },
  })
);

app.use(express.static(publicDir, { index: false }));

// Which secure port (if any) actually bound in this run. Published so the portal can point a
// teacher from the plain http address to the secure one instead of only telling him it is wrong.
let securePortLive = 0;

app.get('/api/health', async (req, res) => {
  let db = 'ok';
  try {
    await pool.query('SELECT 1');
  } catch {
    db = 'down';
  }
  res.status(db === 'ok' ? 200 : 503).json({
    status: db === 'ok' ? 'healthy' : 'degraded',
    database: db,
    system: 'NEXORA / CampusCast Digital Signage API',
    castSecurePort: securePortLive,
    timestamp: new Date().toISOString(),
  });
});

// ── API ──────────────────────────────────────────────────────────
// Public: login + TV-facing device endpoints (authenticated by device key when enabled).
app.use('/api/v1/auth', authRouter);
app.use('/api/v1/device', deviceRouter);
// Settings does its own mixed (admin OR device) auth for the ticker toggle.
app.use('/api/v1/settings', auditMutations, settingsRouter);
// Everything below requires a signed-in user; each router enforces its own RBAC for writes.
const guarded = [authRequired, auditMutations];
// The console routers additionally require at least one console menu, so a faculty account
// (Faculty Portal only) cannot read screens, media, users, … straight from the API.
// Left out on purpose: /auth (sign-in and the caller's own session), /device (the TV players),
// /casting (the portal's own endpoints, gated per-route by the 'faculty' menu) and /settings
// (its own mixed admin-OR-device auth — the players read the TV bar without a login).
const consoleGuarded = [authRequired, requireConsoleAccess, auditMutations];
app.use('/api/v1/screens', ...consoleGuarded, screensRouter);
app.use('/api/v1/media', ...consoleGuarded, mediaRouter);
app.use('/api/v1/playlists', ...consoleGuarded, playlistsRouter);
app.use('/api/v1/campaigns', ...consoleGuarded, campaignsRouter);
app.use('/api/v1/groups', ...consoleGuarded, groupsRouter);
app.use('/api/v1/publishing', ...consoleGuarded, publishingRouter);
app.use('/api/v1/users', ...consoleGuarded, usersRouter);
app.use('/api/v1/control', ...consoleGuarded, controlRouter);
app.use('/api/v1/notices', ...consoleGuarded, noticesRouter);
// Smart Cast: admin endpoints check the 'smartcast' menu per-route; the faculty portal
// endpoints (/me/*, /sessions) check the 'faculty' menu per-route. Both need a signed-in user.
app.use('/api/v1/casting', ...guarded, castingRouter);
app.use('/api/v1', ...consoleGuarded, adminRouter);
app.use('/api', (req, res) => res.status(404).json({ success: false, error: 'Unknown API endpoint.' }));

// ── Built CMS (production: one port serves UI + API) ─────────────
if (fs.existsSync(path.join(distDir, 'index.html'))) {
  app.use(express.static(distDir, { index: false, maxAge: '1h' }));
  // Never cache the SPA entry point. Each load must discover the current
  // hashed JavaScript bundle after a deployment; stale HTML can otherwise
  // request a removed/older bundle on only some devices.
  app.get(/^\/(?!api\/|uploads\/).*/, (req, res) => {
    res.set('Cache-Control', 'no-cache');
    res.sendFile(path.join(distDir, 'index.html'));
  });
}

app.use(errorHandler);

async function start() {
  try {
    await checkDb();
    await runMigrations();
    await bootstrapUsers();
  } catch (err) {
    console.error('❌ Startup failed:', err.message);
    console.error('   Check that MySQL/MariaDB is running and DB_* settings in .env are correct.');
    process.exit(1);
  }

  // Any cast session left "live" in the DB belongs to a previous run: the in-memory
  // signaling sockets are gone, so mark them ended instead of showing a phantom session.
  try {
    const [stale] = await pool.query(
      "UPDATE cast_sessions SET status='Ended', end_reason='server-restarted', ended_at=NOW() WHERE status IN ('Waiting','Connecting','Live')"
    );
    if (stale.changedRows) console.log(`📡 Closed ${stale.changedRows} cast session(s) left over from the previous run.`);
  } catch (err) {
    console.warn('Cast session cleanup skipped:', err.message);
  }

  const stopJobs = startBackgroundJobs();
  const server = app.listen(config.port, '0.0.0.0', () => {
    const ip = lanIp();
    console.log(`🚀 API running:        http://localhost:${config.port}  (LAN: http://${ip}:${config.port})`);
    console.log(`📺 TV manifest:        http://${ip}:${config.port}/api/v1/device/<screenId>/manifest`);
    console.log(`🔒 Device keys:        ${config.requireDeviceKey ? 'REQUIRED' : 'optional (set CAMPUSCAST_REQUIRE_DEVICE_KEY=1 to enforce)'}`);
    if (fs.existsSync(path.join(distDir, 'index.html'))) console.log(`🖥️  CMS + TV player:    http://${ip}:${config.port}`);
  });
  // Big media uploads (1 GB+) over Wi-Fi can take longer than Node's 5-minute default request timeout — never abort them.
  server.requestTimeout = 0;
  server.headersTimeout = 0;

  // Smart Cast signaling rides the same HTTP server on the /ws/cast path (media never touches us).
  attachCastSignaling(server);

  // ── Secure listener: screen capture needs a secure address ────────────────
  // A browser hands out getDisplayMedia only on https or http://localhost, so a laptop opened
  // on its LAN IP — the very address the classroom display is configured with — cannot cast,
  // however the app is written. The same express app and the same /ws/cast channel are served
  // again over https, using the self-signed certificate in server/certs (created once with
  // node server/scripts/makeDevCert.js). The browser warns once, "Advanced -> Proceed", and
  // after that the page may share the screen. The TV side is deliberately untouched: WebRTC
  // needs no secure context, so displays keep using the plain http port.
  if (config.httpsPort) {
    const keyFile = path.join(__dirname, 'certs', 'nexora-dev.key');
    const crtFile = path.join(__dirname, 'certs', 'nexora-dev.crt');
    if (!fs.existsSync(keyFile) || !fs.existsSync(crtFile)) {
      console.log('💡 No https certificate: screen sharing works only on http://localhost.');
      console.log('   Enable it on the LAN IP too with:  node server/scripts/makeDevCert.js');
    } else {
      try {
        const secure = https.createServer({ key: fs.readFileSync(keyFile), cert: fs.readFileSync(crtFile) }, app);
        secure.requestTimeout = 0;
        secure.headersTimeout = 0;
        // A port already taken (a second server on this machine) is worth knowing about, but it
        // must not take the plain http portal — and with it the TVs — down with it.
        secure.on('error', (err) => {
          securePortLive = 0;
          console.warn(`⚠️  Secure listener on :${config.httpsPort} not started: ${err.code || err.message}`);
        });
        secure.listen(config.httpsPort, '0.0.0.0', () => {
          securePortLive = config.httpsPort;
          const ip = lanIp();
          console.log(`🔐 Secure portal:      https://localhost:${config.httpsPort}  (LAN: https://${ip}:${config.httpsPort})`);
        });
        attachCastSignaling(secure);
      } catch (err) {
        console.warn('Secure listener not started:', err.message);
      }
    }
  }

  const shutdown = (sig) => {
    console.log(`\n${sig} received — shutting down…`);
    stopJobs();
    server.close(async () => {
      await pool.end().catch(() => {});
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 10_000).unref();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

process.on('unhandledRejection', (err) => console.error('Unhandled rejection:', err));
start();
