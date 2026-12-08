/**
 * Throwaway probe (not part of the product): tells us how a browser window opened by the Nexora
 * desktop app (msedge/chrome --app=URL) differs in JavaScript from a normal browser tab, so the
 * Faculty Portal can hide the "Class reminders" card only in the app window.
 *
 *   node server/scripts/windowprobe.js          -> starts on 127.0.0.1:47999
 * Open the printed address once in a normal tab and once with --app=...; each load prints one line.
 * Stop it with the id shown when it was started in the background.
 */
const http = require('http');

const PORT = Number(process.env.PROBE_PORT || 47999);

const PAGE = `<!doctype html><meta charset="utf-8"><title>Nexora window probe</title>
<body style="font:14px system-ui;padding:24px">
<pre id="out">measuring…</pre>
<script>
function dm(){
  var modes = ['browser','standalone','minimal-ui','window-controls-overlay','tabbed'];
  var hits = [];
  try { modes.forEach(function(m){ if (matchMedia('(display-mode: ' + m + ')').matches) hits.push(m); }); } catch (e) {}
  return hits.join('+') || 'none';
}
function report(mode){
  var d = {
    windowType: mode,
    uaMode: mode,
    displayMode: dm(),
    iosStandalone: navigator.standalone === true,
    outerMinusInnerH: (window.outerHeight - window.innerHeight),
    outerMinusInnerW: (window.outerWidth - window.innerWidth),
    inner: window.innerWidth + 'x' + window.innerHeight,
    outer: window.outerHeight + 'x' + window.outerWidth,
    screen: screen.width + 'x' + screen.height,
    avail: screen.availWidth + 'x' + screen.availHeight,
    dpr: window.devicePixelRatio,
    fullscreen: !!document.fullscreenElement,
    hasWebviewObj: !!(window.chrome && window.chrome.webview),
    ua: navigator.userAgent.slice(0, 160)
  };
  document.getElementById('out').textContent = JSON.stringify(d, null, 2);
  var extra = '';
  if (navigator.userAgentData && navigator.userAgentData.getHighEntropyValues) {
    navigator.userAgentData.getHighEntropyValues(['mode','platform','platformVersion','fullVersionList'])
      .then(function(h){
        fetch('/r?type=' + encodeURIComponent(mode) + '&uh=' + d.outerMinusInnerH + '&uw=' + d.outerMinusInnerW
          + '&dm=' + encodeURIComponent(d.displayMode) + '&uachmode=' + encodeURIComponent(String(h.mode))
          + '&brands=' + encodeURIComponent((h.fullVersionList||[]).map(function(f){return f.brand}).join(',')))
          .catch(function(){});
      });
  } else {
    fetch('/r?type=' + encodeURIComponent(mode) + '&uh=' + d.outerMinusInnerH + '&uw=' + d.outerMinusInnerW
      + '&dm=' + encodeURIComponent(d.displayMode) + '&uachmode=none&brands=').catch(function(){});
  }
  void extra;
}
setTimeout(function(){ report(new URLSearchParams(location.search).get('type') || 'unknown'); }, 300);
</script>`;

const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://127.0.0.1');
  if (u.pathname === '/r') {
    console.log('RESULT ' + JSON.stringify(Object.fromEntries(u.searchParams)));
    res.writeHead(204).end();
    return;
  }
  console.log('LOAD ' + req.url);
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(PAGE);
});

server.listen(PORT, '127.0.0.1', () => {
  console.log('probe on http://127.0.0.1:' + u0());
  function u0() { return PORT + '/?type=TAB  (open normally)  and  --app=http://127.0.0.1:' + PORT + '/?type=APPWINDOW'; }
});
