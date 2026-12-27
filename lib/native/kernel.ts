// Generated hex avoids accidental credential-shaped substrings in Base64.
function decode(hex: string) {
  if (typeof Uint8Array.fromHex === "function") return Uint8Array.fromHex(hex);
  // Older WebViews have WebAssembly but no Uint8Array.fromHex.
  if (hex.length % 2 || /[^0-9a-f]/.test(hex)) throw new Error("Invalid kernel bytes");
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return bytes;
}

// The host may prohibit Wasm. Do not retry a rejected module on each event.
export function kernel(hex: string) {
  let instance: WebAssembly.Instance | null | undefined;
  function disable() { instance = null; }
  function load<T extends object>(): (T & { memory: WebAssembly.Memory }) | null {
    if (instance === undefined) {
      try {
        instance = new WebAssembly.Instance(new WebAssembly.Module(decode(hex)));
      } catch {
        disable();
      }
    }
    return instance ? instance.exports as T & { memory: WebAssembly.Memory } : null;
  }
  return { load, disable };
}
