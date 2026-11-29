// Stable identifiers for imported bank transactions.
//
// A bank transaction's ledger uuid is derived, not random: re-pulling the
// same bank row always yields the same uuid, so an import is idempotent and
// every edition (Cloud, Desktop) agrees on identity without coordination.

import { utf8Encode } from "./encoding.js";
import type { BankProvider } from "./types.js";

// PERMANENT. The UUIDv5 namespace for bank-imported transactions, generated
// once at random for Balance. Changing it changes every derived uuid, which
// would re-import (duplicate) every bank transaction ever imported.
export const BANK_TX_NAMESPACE = "5d154555-46b1-48c5-b3fb-e3e3cb5764b0";

// The provider-scoped name of a bank transaction; also stored as the ledger
// row's external (provider) transaction ID. ":" and "%" inside the parts are
// percent-escaped so distinct (account, transaction) pairs can never produce
// the same name ("a:b" + "c" vs "a" + "b:c"). IDs without those characters,
// which is every SimpleFIN ID seen so far, appear verbatim. PERMANENT format.
export function externalIdFor(provider: BankProvider, providerAccountId: string, providerTxId: string): string {
  const esc = (s: string) => s.replace(/%/g, "%25").replace(/:/g, "%3A");
  return `${provider}:${esc(providerAccountId)}:${esc(providerTxId)}`;
}

export function deriveTransactionUuid(provider: BankProvider, providerAccountId: string, providerTxId: string): string {
  return uuidV5(externalIdFor(provider, providerAccountId, providerTxId), BANK_TX_NAMESPACE);
}

// RFC 4122 §4.3 name-based UUID, SHA-1 (version 5).
export function uuidV5(name: string, namespace: string): string {
  const hex = namespace.replace(/-/g, "");
  if (!/^[0-9a-fA-F]{32}$/.test(hex)) throw new TypeError("namespace must be a UUID");
  const nameBytes = utf8Encode(name);
  const input = new Uint8Array(16 + nameBytes.length);
  for (let i = 0; i < 16; i++) input[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  input.set(nameBytes, 16);
  const h = sha1(input);
  h[6] = (h[6] & 0x0f) | 0x50;
  h[8] = (h[8] & 0x3f) | 0x80;
  let out = "";
  for (let i = 0; i < 16; i++) {
    if (i === 4 || i === 6 || i === 8 || i === 10) out += "-";
    out += h[i].toString(16).padStart(2, "0");
  }
  return out;
}

// FIPS 180-4 SHA-1. Used only for UUIDv5 identity, never for security.
export function sha1(message: Uint8Array): Uint8Array {
  const bitLength = message.length * 8;
  const padded = new Uint8Array((((message.length + 8) >> 6) + 1) << 6);
  padded.set(message);
  padded[message.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(padded.length - 8, Math.floor(bitLength / 0x1_0000_0000));
  view.setUint32(padded.length - 4, bitLength >>> 0);

  let h0 = 0x67452301, h1 = 0xefcdab89, h2 = 0x98badcfe, h3 = 0x10325476, h4 = 0xc3d2e1f0;
  const w = new Uint32Array(80);
  for (let off = 0; off < padded.length; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(off + i * 4);
    for (let i = 16; i < 80; i++) {
      const x = w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16];
      w[i] = (x << 1) | (x >>> 31);
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4;
    for (let i = 0; i < 80; i++) {
      let f: number, k: number;
      if (i < 20) { f = (b & c) | (~b & d); k = 0x5a827999; }
      else if (i < 40) { f = b ^ c ^ d; k = 0x6ed9eba1; }
      else if (i < 60) { f = (b & c) | (b & d) | (c & d); k = 0x8f1bbcdc; }
      else { f = b ^ c ^ d; k = 0xca62c1d6; }
      const t = (((a << 5) | (a >>> 27)) + f + e + k + w[i]) >>> 0;
      e = d; d = c; c = (b << 30) | (b >>> 2); b = a; a = t;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0; h4 = (h4 + e) >>> 0;
  }
  const out = new Uint8Array(20);
  const ov = new DataView(out.buffer);
  [h0, h1, h2, h3, h4].forEach((v, i) => ov.setUint32(i * 4, v));
  return out;
}
