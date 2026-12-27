// Page-local, one-shot GETs. Nothing is written to storage or incorporated in
// the page HTML. The regular callers still validate the response and session.
type OpeningWindow = Window & { __cueloOpening?: Map<string, Promise<Response | undefined>> };

export function takeOpeningRead(path: string) {
  const pending = typeof window === "object" ? (window as OpeningWindow).__cueloOpening : undefined;
  const response = pending?.get(path);
  pending?.delete(path);
  return response;
}

export const workspaceViews = ["workspace", "translator", "security", "upkeep"];

// Start code compilation and both reads while the browser parses the client
// bundle. wasm-bindgen shares its initialization promise with the island mount.
export function openingScript(briefQuery: string) {
  return `(() => {
    const params = new URLSearchParams(location.search);
    if (${JSON.stringify(workspaceViews)}.includes(params.get('view'))) return;
    const opening = window.__cueloOpening = new Map();
    const discard = () => { opening.clear(); delete window.__cueloOpening; };
    window.addEventListener('pagehide', discard, { once: true });
    setTimeout(discard, 3000);
    const read = path => opening.set(path, fetch(path, {
      cache: 'no-store', mode: 'same-origin', redirect: 'error', signal: AbortSignal.timeout(3000)
    }).catch(() => undefined));
    read('/api/sessions?recent=1');
    const id = params.get('session');
    if (!params.get('cwd')?.trim() && id && /^[a-f0-9-]{36}$/i.test(id)) {
      read('/api/sessions/' + id + '?${briefQuery}&brief=1');
    }
    import('/studio/studio.js').then(m => m.default()).catch(() => {});
  })()`;
}
