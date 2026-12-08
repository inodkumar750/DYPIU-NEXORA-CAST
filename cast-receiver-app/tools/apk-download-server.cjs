// Serves one file - NEXORA-CAST-RECEIVER.apk - over the LAN so a TV browser (or a phone) can download it
// without a pen drive. Run: node tools/apk-download-server.js [port]   (Ctrl+C to stop)
// It is separate from the Nexora server on :5000 and shares no code with it.
const http = require('http');
const fs = require('fs');
const path = require('path');

const APK = path.resolve(__dirname, '../app/build/outputs/apk/release/NEXORA-CAST-RECEIVER.apk');
const NAME = 'NEXORA-CAST-RECEIVER.apk';
const PORT = Number(process.argv[2] || 8099);

http.createServer((req, res) => {
  const url = req.url.split('?')[0];
  if (url !== '/' && url !== '/' + NAME) { res.writeHead(404).end('not found'); return; }
  let stat;
  try { stat = fs.statSync(APK); } catch { res.writeHead(404).end('APK not built yet'); return; }
  res.writeHead(200, {
    'Content-Type': 'application/vnd.android.package-archive',
    'Content-Length': stat.size,
    'Content-Disposition': 'attachment; filename="' + NAME + '"',
  });
  fs.createReadStream(APK).pipe(res);
}).listen(PORT, '0.0.0.0', () => {
  console.log('APK download ready on port ' + PORT + ' -> ' + APK + ' (' + fs.statSync(APK).size + ' bytes)');
  console.log('Open on the TV or phone: http://<this-laptop-ip>:' + PORT + '/' + NAME);
});
