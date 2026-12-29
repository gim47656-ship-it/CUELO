export const PUBLIC_MIRROR = 'gim47656-ship-it/CUELO';

/** @param {string} log */
export function publicRevision(log) {
  const markers = [...log.matchAll(/\bPUBLIC_COMMIT=(\S+)/g)].map(m => m[1]);
  if (markers.length !== 1) throw Error('Expected one PUBLIC_COMMIT in the publication log');
  const marker = markers[0];
  if (marker === 'none') return null;
  const revision = marker.slice(PUBLIC_MIRROR.length + 1);
  if (!marker.startsWith(`${PUBLIC_MIRROR}@`) || !/^[0-9a-f]{40}$/.test(revision)) throw Error('Unexpected public revision');
  return revision;
}
