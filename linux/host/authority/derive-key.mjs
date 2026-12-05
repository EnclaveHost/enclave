// linux/host/authority/derive-key.mjs - an RSA-2048 key computed from a 32-byte secret, the same key every time.
// The Enclave Secure Boot Authority's key is never stored: it is recomputed from a secret only the owner's hardware
// wallet can produce (authority.sh), used, and wiped. PC firmware verifies RSA and nothing a hardware wallet signs
// with, so the wallet cannot be the signer itself; this makes it the only place the signer can come from.
//
// The derivation is frozen (v1): changing a byte of it changes the authority.
//   stream(label) = SHAKE256("enclave-authority-rsa-v1\n" || secret(32) || label), 128 bytes
//   prime(label)  = the first prime p >= stream(label) with its top two bits and low bit set, going up by 2, such that
//                   gcd(p - 1, 65537) = 1      (40 Miller-Rabin rounds)
//   p = prime("p"), q = prime("q"), swapped so p > q; e = 65537
// Two top bits set in each prime make n exactly 2048 bits. A weak secret gives a weak key: the caller passes 32 bytes
// of real entropy.
//   printf HEX64 | node derive-key.mjs            -> PKCS#8 PEM on stdout
import { createHash, checkPrimeSync, createPrivateKey } from "node:crypto";

const E = 65537n;
const toBig = (buf) => BigInt("0x" + buf.toString("hex"));
const b64u = (n) => Buffer.from(n.toString(16).padStart(Math.ceil(n.toString(16).length / 2) * 2, "0"), "hex").toString("base64url");
const modInv = (a, m) => { let [r0, r1, s0, s1] = [m, a % m, 0n, 1n]; while (r1) { const q = r0 / r1; [r0, r1, s0, s1] = [r1, r0 - q * r1, s1, s0 - q * s1]; } if (r0 !== 1n) throw new Error("not invertible"); return ((s0 % m) + m) % m; };

function prime(secret, label) {
  const stream = createHash("shake256", { outputLength: 128 }).update("enclave-authority-rsa-v1\n").update(secret).update(label).digest();
  stream[0] |= 0xc0; stream[127] |= 1;
  for (let p = toBig(stream); ; p += 2n) if ((p - 1n) % E !== 0n && checkPrimeSync(p, { checks: 40 })) return p;
}

export function deriveRsaKey(secret) {
  if (!Buffer.isBuffer(secret) || secret.length !== 32) throw new Error("the secret is 32 bytes");
  let p = prime(secret, "p"), q = prime(secret, "q");
  if (p === q) throw new Error("degenerate secret");
  if (p < q) [p, q] = [q, p];
  const n = p * q, d = modInv(E, (p - 1n) * (q - 1n));
  const jwk = { kty: "RSA", n: b64u(n), e: b64u(E), d: b64u(d), p: b64u(p), q: b64u(q), dp: b64u(d % (p - 1n)), dq: b64u(d % (q - 1n)), qi: b64u(modInv(q, p)) };
  return createPrivateKey({ key: jwk, format: "jwk" });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const chunks = []; for await (const c of process.stdin) chunks.push(c);
  const hex = Buffer.concat(chunks).toString("utf8").trim();
  if (!/^[0-9a-f]{64}$/.test(hex)) { console.error("stdin: 64 lowercase hex characters"); process.exit(2); }
  process.stdout.write(deriveRsaKey(Buffer.from(hex, "hex")).export({ type: "pkcs8", format: "pem" }));
}
