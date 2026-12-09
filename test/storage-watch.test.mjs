// scripts/storage/storage-watch.mjs: what counts as a storage problem.
import test from "node:test";
import assert from "node:assert/strict";
import { judgeFunding, parseArgs, imageUrl } from "../scripts/storage/storage-watch.mjs";

const SC = (n) => (BigInt(Math.round(n * 1e4)) * 10n ** 20n).toString();

test("a funded, running indexer with no refused renewals is in order", () => {
  const j = judgeFunding({ active: "active", spendableH: SC(1000), good: 50, fundingRefusals2h: 0 }, 17);
  assert.equal(j.spendable, 1000); assert.equal(j.need, 850); assert.deepEqual(j.problems, []);
});

test("the conditions that lost data in 2026-11 are each reported", () => {
  // 2026-11-11 on: renewals refused with 2-3 SC spendable
  const nov = judgeFunding({ active: "active", spendableH: SC(2.5), good: 52, fundingRefusals2h: 40 }, 17);
  assert.equal(nov.problems.length, 2);
  assert.match(nov.problems[0], /40 contract renewal\(s\) refused for lack of funds/);
  assert.match(nov.problems[1], /has 2\.5 SC; the next renewal round needs about 884 SC/);
  // today: 690.7 SC against 52 good contracts is short of the next round
  assert.match(judgeFunding({ active: "active", spendableH: "690724183250670039694474249", good: 52, fundingRefusals2h: 0 }, 17).problems[0], /690\.7 SC/);
  assert.match(judgeFunding({ active: "inactive", spendableH: SC(5000), good: 1, fundingRefusals2h: 0 }, 17).problems[0], /indexer is inactive/);
});

test("arguments are checked; a whole-VM manifest is looked for on the VM store, everything else on IPFS", () => {
  assert.throws(() => parseArgs(["--owner", "nope"]), /must be an address/);
  assert.throws(() => parseArgs(["--bogus"]), /unknown argument/);
  const o = parseArgs([]);
  const vm = JSON.stringify({ runtime: "sev-snp-vm", image: { manifest: { cid: "bafkreiabc" } } });
  assert.equal(imageUrl(o, "bafkreiabc", vm), "https://get.enclave.host/windows/lab-linuxhost/bafkreiabc");
  assert.equal(imageUrl(o, "bafybeixyz", '{"wasi":"0.2"}'), "https://ipfs.enclave.host/ipfs/bafybeixyz");
});
