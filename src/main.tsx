import {createRoot} from 'react-dom/client';
import App from './App.tsx';
import {desktopConnected, startDesktopHandoff, startDesktopPresence} from './cast/desktopBridge.ts';
import {retirePortalApp} from './cast/portalApp.ts';
import './index.css';

createRoot(document.getElementById('root')!).render(<App />);

// Faculty are reminded by the installed desktop app now, not by an installed browser app. Any portal
// install left behind by an earlier visit is taken down on the first page load, from any page — a
// classroom player included. Does nothing where nothing was ever installed.
void retirePortalApp();

// The Nexora desktop app is what carries class reminders now, but only a signed-in browser page knows
// whose session to hand over. So: is the app on this laptop? If it is, this window says "I am open"
// and passes the session along once, after which the app reminds on its own. Without the app nothing
// is ever posted, so nothing changes on a laptop that never installed it.
const watch = (recheck: boolean) => {
  void desktopConnected(recheck).then((present) => {
    if (present) {
      startDesktopPresence();
      startDesktopHandoff();
    } else {
      window.setTimeout(() => watch(true), 5 * 60_000); // installed after load: look again shortly
    }
  });
};
watch(false);
