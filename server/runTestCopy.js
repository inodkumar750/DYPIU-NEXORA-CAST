/**
 * This folder is the separate test copy of Nexora ("DYPIU Nexora Cast"), so it must never share a
 * port or a database with the main project. Those values are fixed here, in a normal source file:
 *   - nothing has to be created by hand before the first run;
 *   - the values are visible to anyone reading the project;
 *   - starting this copy with `npm run server` cannot write to the main Nexora database.
 *
 * A value given in the shell still wins (dotenv does not overwrite what is already set), so this
 * file can be overridden without editing it.
 *
 * Start this copy with:  npm run server     (CMS + API on http://localhost:5100)
 */

const defaults = {
  PORT: '5100',
  CAMPUSCAST_HTTPS_PORT: '5444',
  // Its own database. The main project keeps campuscast_db.
  DB_NAME: 'dypiu_nexora_cast',
  CAMPUSCAST_CORS_ORIGINS:
    'http://localhost:5100,http://127.0.0.1:5100,http://10.40.6.223:5100,http://localhost:3100',
  // Classroom laptops and TVs are often on different campus subnets; STUN is what lets them find
  // each other there. On a single LAN it finds nothing extra and costs nothing.
  CAMPUSCAST_CAST_STUN_URL: 'stun:stun.l.google.com:19302',
};

for (const [name, value] of Object.entries(defaults)) {
  if (!process.env[name]) process.env[name] = value;
}

// Dynamic import on purpose: the values above have to be set before server/config.js reads them.
await import('./index.js');
