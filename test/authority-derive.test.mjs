// The Secure Boot authority's key derivation is frozen: these vectors must never change (linux/host/authority).
import test from "node:test";
import assert from "node:assert/strict";
import { createHash, createPublicKey, sign, verify } from "node:crypto";
import { deriveRsaKey } from "../linux/host/authority/derive-key.mjs";

const fp = (key) => createHash("sha256").update(createPublicKey(key).export({ type: "spki", format: "der" })).digest("hex");

test("one secret gives one key, a 2048-bit RSA key that signs", () => {
  const s = Buffer.alloc(32, 7), a = deriveRsaKey(s), b = deriveRsaKey(s);
  assert.equal(fp(a), fp(b));
  assert.equal(a.asymmetricKeyDetails.modulusLength, 2048);
  assert.equal(a.asymmetricKeyDetails.publicExponent, 65537n);
  const sig = sign("sha256", Buffer.from("x"), a);
  assert.ok(verify("sha256", Buffer.from("x"), createPublicKey(a), sig));
});
test("another secret gives another key", () => { assert.notEqual(fp(deriveRsaKey(Buffer.alloc(32, 7))), fp(deriveRsaKey(Buffer.alloc(32, 8)))); });
test("frozen vector (v1): the key for the secret 0x07 x 32", () => { assert.equal(fp(deriveRsaKey(Buffer.alloc(32, 7))), "4c7a2c44817842eecb391fbd62f0bb1768d95d300f9539cb0550f08df2e1ba75"); });
test("refuses a secret that is not 32 bytes", () => { assert.throws(() => deriveRsaKey(Buffer.alloc(31))); assert.throws(() => deriveRsaKey("00".repeat(32))); });
