import { describe, expect, it } from "vitest";
import { BANK_TX_NAMESPACE, deriveTransactionUuid, externalIdFor, uuidV5 } from "../src/index.js";

describe("uuidV5", () => {
  // Reference values cross-checked against Python's uuid.uuid5 and the `uuid`
  // npm package's v5 test vectors.
  it("matches known RFC 4122 v5 vectors", () => {
    const DNS = "6ba7b810-9dad-11d1-80b4-00c04fd430c8";
    const URL_NS = "6ba7b811-9dad-11d1-80b4-00c04fd430c8";
    expect(uuidV5("python.org", DNS)).toBe("886313e1-3b8a-5372-9b90-0c9aee199e5d");
    expect(uuidV5("www.example.com", DNS)).toBe("2ed6657d-e927-568b-95e1-2665a8aea6a2");
    expect(uuidV5("hello.example.com", DNS)).toBe("fdda765f-fc57-5604-a269-52a7df8164ec");
    expect(uuidV5("http://example.com/hello", URL_NS)).toBe("3bbcee75-cecc-5b56-8031-b6641c1ed1f1");
    expect(uuidV5("hello", URL_NS)).toBe("074171de-bc84-5ea4-b636-1135477620e1");
  });

  it("hashes names across SHA-1 block boundaries and non-ASCII names", () => {
    // Python: uuid.uuid5(uuid.NAMESPACE_DNS, "a" * 55 / 56 / 200, "café 🙂")
    const DNS = "6ba7b810-9dad-11d1-80b4-00c04fd430c8";
    expect(uuidV5("a".repeat(55), DNS)).toBe("ab36061e-9983-59b3-a171-f60bda1e5897");
    expect(uuidV5("a".repeat(56), DNS)).toBe("3fa6c3cd-527c-5c97-b3b3-25a1c8b0e0ba");
    expect(uuidV5("a".repeat(200), DNS)).toBe("fe30bfa6-ef90-59b3-b108-118411d0f0ab");
    expect(uuidV5("café 🙂", DNS)).toBe("69aedb31-54a7-553d-836b-c71ac3bf231c");
  });
});

describe("bank transaction identity", () => {
  it("keeps the namespace permanent", () => {
    expect(BANK_TX_NAMESPACE).toBe("5d154555-46b1-48c5-b3fb-e3e3cb5764b0");
    expect(deriveTransactionUuid("simplefin", "ACT-1", "TRN-1")).toBe("24842e05-735d-5b34-be5a-9a65ae746cd2");
  });

  it("derives the uuid from the external id", () => {
    expect(externalIdFor("simplefin", "ACT-1", "TRN-1")).toBe("simplefin:ACT-1:TRN-1");
    expect(deriveTransactionUuid("simplefin", "ACT-1", "TRN-1")).toBe(uuidV5("simplefin:ACT-1:TRN-1", BANK_TX_NAMESPACE));
  });

  it("cannot collide when ids contain the separator", () => {
    expect(externalIdFor("simplefin", "a:b", "c")).toBe("simplefin:a%3Ab:c");
    expect(externalIdFor("simplefin", "a", "b:c")).toBe("simplefin:a:b%3Ac");
    expect(externalIdFor("simplefin", "a%3Ab", "c")).toBe("simplefin:a%253Ab:c");
    expect(deriveTransactionUuid("simplefin", "a:b", "c")).not.toBe(deriveTransactionUuid("simplefin", "a", "b:c"));
  });
});
