/* Deploy entry for Hostinger's Node.js Web Apps.
   Their runner (/usr/local/lsws/fcgi-bin/lsnode.js) loads the entry file with require(), and require()
   refuses an ES module graph that contains top-level await — which server/index.js is part of, because
   package.json sets "type": "module". This file is CommonJS (.cjs), so require() accepts it, and it
   starts the app with import(), which has no such limit. Point the panel's Entry file at
   server/hostinger.cjs. Nothing here sets ports or database names: server/config.js and server/db.js
   take those from the environment variables set in the deploy screen. */
import('./index.js').catch((err) => {
  console.error('NEXORA CAST failed to start:', (err && err.message) || err);
  process.exit(1);
});
