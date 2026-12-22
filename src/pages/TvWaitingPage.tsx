import React, { useEffect } from 'react';
import { WaitingSlate } from '../components/tv/WaitingSlate';

/**
 * Shown on a TV that does not know its Screen ID yet.
 *
 * Pairing codes are gone: a display connects directly by the Screen ID the IT desk files
 * for its classroom (313-PROJ, 313-LTV, 313-RTV). A player that has never been told its ID
 * sits on this slate until one arrives — typed into the Nexora app on the TV, or carried by
 * the URL as ?screen=. Nothing is posted to the DYPIU OS loader: BACK goes home as usual,
 * and the player marks itself paired (the loader's 'ready' event) the moment it has an ID.
 */
export const TvWaitingPage: React.FC = () => {
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    /* ?pair=1 is now "forget the stored id" — the DYPIU OS repair command lands here. Drop the
       stale id so the player cannot pick it up again on a later plain open, and do not poll: an
       id that is wrong is exactly what repair means to escape. */
    if (params.get('pair') === '1') {
      try {
        window.localStorage.removeItem('nexora_screen_id');
        window.localStorage.removeItem('nexora_device_key');
      } catch {
        /* storage unavailable: nothing stored can hurt us either */
      }
      return;
    }
    /* If the id appears while this page is open (an app dialog storing it, a helper script),
       take it and become the player without anyone touching the remote. */
    const timer = window.setInterval(() => {
      let id = '';
      try {
        id = window.localStorage.getItem('nexora_screen_id') || '';
      } catch {
        return;
      }
      if (!id) return;
      window.clearInterval(timer);
      const key = window.localStorage.getItem('nexora_device_key') || '';
      const embedded = params.get('embedded') === '1' ? '&embedded=1' : '';
      window.location.replace(
        `/tv?kiosk=1&ticker=1${embedded}&tv=${encodeURIComponent(id)}${key ? `&key=${encodeURIComponent(key)}` : ''}`,
      );
    }, 3000);
    return () => window.clearInterval(timer);
  }, []);

  return <WaitingSlate footer={`${window.location.host} · direct connection — no pairing code`} />;
};

export default TvWaitingPage;
