import React, { useEffect, useRef, useState } from 'react';
import { API_BASE } from '../api/signageApi';
import { PairingSlate } from '../components/tv/PairingSlate';

/** Shown on a TV that does not know its screen yet. The admin adopts the code in the CMS (Control Center). */
export const TvPairingPage: React.FC = () => {
  const [code, setCode] = useState('');
  const [secondsLeft, setSecondsLeft] = useState(0);
  const [error, setError] = useState('');
  const codeRef = useRef('');

  useEffect(() => {
    let stopped = false;
    let timer: number | undefined;
    const embedded = new URLSearchParams(window.location.search).get('embedded') === '1';
    if (embedded) window.parent.postMessage({ type: 'dypiu-os', event: 'pairing' }, '*');

    const start = async () => {
      try {
        const res = await fetch(`${API_BASE}/device/pair/start`, { method: 'POST' });
        const json = await res.json();
        if (!json.success) throw new Error(json.error || 'Pairing is not available.');
        codeRef.current = json.code;
        setCode(json.code);
        setSecondsLeft(json.expiresInSeconds || 600);
        setError('');
      } catch {
        setError('Cannot reach the NEXORA server. Retrying…');
        codeRef.current = '';
        setCode('');
      }
    };

    const tick = async () => {
      if (stopped) return;
      if (!codeRef.current) {
        await start();
      } else {
        try {
          const res = await fetch(`${API_BASE}/device/pair/status/${codeRef.current}`);
          const json = await res.json();
          if (json.state === 'paired' && json.screenId) {
            try {
              window.localStorage.setItem('nexora_screen_id', json.screenId);
              window.localStorage.setItem('nexora_device_key', json.deviceKey || '');
            } catch {
              /* storage unavailable: the URL below still carries the id */
            }
            const key = json.deviceKey ? `&key=${encodeURIComponent(json.deviceKey)}` : '';
            window.location.replace(`/tv?kiosk=1&ticker=1${embedded ? '&embedded=1' : ''}&tv=${encodeURIComponent(json.screenId)}${key}`);
            return;
          }
          if (json.state === 'expired') {
            codeRef.current = '';
            await start();
          }
        } catch {
          setError('Waiting for the NEXORA server…');
        }
      }
      timer = window.setTimeout(tick, 3000);
    };

    tick();
    const countdown = window.setInterval(() => setSecondsLeft((s) => Math.max(0, s - 1)), 1000);
    return () => {
      stopped = true;
      window.clearTimeout(timer);
      window.clearInterval(countdown);
    };
  }, []);

  /* The three steps and the whole layout live in PairingSlate, shared with the code a registered display
     shows, so the two screens give the same answer in the same words and — the reason for sharing rather
     than copying — fit a television whose browser reports a small viewport instead of the panel's real
     size. Fixed pixel sizes inside a centred box used to be cut off at both ends: the banner lost its top
     and the third instruction vanished below the edge. */
  return <PairingSlate code={code} secondsLeft={secondsLeft} note={error || undefined} />;
};
