/**
 * Finds the faculty laptop app files so the portal can offer them as a download.
 *
 * The installers are built on their own machines (Windows for the .exe, a Mac for the .dmg - a Mac app
 * cannot be built on Windows), so this server usually just holds whatever IT dropped in
 * desktop/installs/. Nothing is generated here and nothing is invented: if a file is not on the disk the
 * portal says so instead of offering a dead button.
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.join(here, '..', '..');

/** Where IT puts the built files. Any of these is accepted, so an existing build works with no copying. */
const SEARCH_DIRS = [
  process.env.CAST_APP_DIR,
  path.join(repoRoot, 'desktop', 'installs'),
  path.join(repoRoot, 'desktop', 'win', 'dist'),
  path.join(repoRoot, 'desktop', 'mac', 'dist'),
  path.join(repoRoot, 'public'),
].filter(Boolean);

export const CAST_APPS = {
  windows: { file: 'NexoraSmartCastSetup.exe', label: 'Windows', note: 'Runs on Windows 10 and 11. No admin password.' },
  mac: { file: 'NexoraSmartCast.dmg', label: 'macOS', note: 'Built on a Mac with desktop/mac/build-mac.sh.' },
};

/** Absolute path of a built installer, or null when it is not on this server. */
export function findCastApp(platform) {
  const entry = CAST_APPS[platform];
  if (!entry) return null;
  for (const dir of SEARCH_DIRS) {
    try {
      const file = path.join(dir, entry.file);
      const stat = fs.statSync(file);
      if (stat.isFile() && stat.size > 0) return { file, size: stat.size, updated: stat.mtime };
    } catch {
      /* not here */
    }
  }
  return null;
}

/** What the portal may offer right now: one entry per platform, or null when the file is missing. */
export function castAppStatus() {
  const out = {};
  for (const platform of Object.keys(CAST_APPS)) {
    const found = findCastApp(platform);
    out[platform] = found
      ? { available: true, label: CAST_APPS[platform].label, size: found.size, updated: found.updated.toISOString() }
      : { available: false, label: CAST_APPS[platform].label };
  }
  return out;
}
