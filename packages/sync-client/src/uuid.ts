// Uuid source with an injectable implementation: Node (tests) has WebCrypto's
// randomUUID on globalThis; Hermes does not, so the app entry point installs
// expo-crypto's implementation at startup (see app/_layout.tsx). Kept out of
// the repo layer so importing repo code never drags in an Expo native module.

let impl: (() => string) | null =
  typeof globalThis.crypto?.randomUUID === "function"
    ? () => globalThis.crypto.randomUUID()
    : null;

export function setUuidSource(fn: () => string) {
  impl = fn;
}

export function newUuid(): string {
  if (!impl) throw new Error("uuid source not configured — call setUuidSource() at startup");
  return impl();
}
