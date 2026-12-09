// A provider that sheds load (429) is asked again before the lease-gas quorum loses its vote
// (network/lease-executor-authority.mjs leaseRpcSet); a provider that is down is not. 2026-12-09: the NucBox's renewals and claims failed with
// "lease-gas RPC quorum did not agree" while blastapi answered 429 to about one request in six.
import test from "node:test";
import assert from "node:assert/strict";
import * as N from "../network/lease-executor-authority.mjs";
import * as C from "../client/lease-executor-authority.mjs";

const rateLimited = () => Object.assign(new Error("HTTP request failed. Status: 429"), { status: 429, details: "Your app has exceeded its compute units per second capacity" });
function peer(host, answers) {
  const calls = [];
  return { calls, transport: { url: `https://${host}/` }, request: async (q) => { calls.push(q.method); const a = answers.shift(); if (a instanceof Error) throw a; return a ?? "0x1"; } };
}

for (const [name, M] of [["network", N], ["client", C]]) {
  test(`${name}: a refused request is asked again and its answer counts`, async () => {
    const a = peer("a.example", [rateLimited(), "0x2a"]), b = peer("b.example", ["0x2a"]), c = peer("c.example", [rateLimited(), rateLimited(), rateLimited()]);
    const rpc = M.leaseRpcSet([a, b, c], { retryDelaysMs: [1] });
    assert.equal(rpc.required, 2);
    const won = await rpc.agree(rpc.peers, (p) => rpc.request(p.client, "eth_blockNumber", []), "the head");
    assert.equal(won.value, "0x2a");
    assert.deepEqual(a.calls, ["eth_blockNumber", "eth_blockNumber"]);   // asked again once
    assert.equal(c.calls.length, 3);                                     // the first ask and two more, then given up
  });

  test(`${name}: an answer, a refusal that is not transient, and a timeout are not asked again`, async () => {
    const wrong = peer("a.example", [Object.assign(new Error("execution reverted"), { code: 3 })]);
    const slow = { calls: [], transport: { url: "https://b.example/" }, request: (q) => { slow.calls.push(q.method); return new Promise(() => {}); } };
    const rpc = M.leaseRpcSet([wrong, slow, peer("c.example", [])], { timeoutMs: 50, retryDelaysMs: [1] });
    await assert.rejects(rpc.request(wrong, "eth_call", []), /reverted/); assert.equal(wrong.calls.length, 1);
    await assert.rejects(rpc.request(slow, "eth_call", []), /lease-gas RPC timeout/); assert.equal(slow.calls.length, 1);
  });

  test(`${name}: still no quorum when two of three keep refusing`, async () => {
    const rpc = M.leaseRpcSet([peer("a.example", ["0x1"]), peer("b.example", Array(5).fill(rateLimited())), peer("c.example", Array(5).fill(rateLimited()))], { retryDelaysMs: [1] });
    await assert.rejects(rpc.agree(rpc.peers, (p) => rpc.request(p.client, "eth_blockNumber", []), "the head"), /did not agree on the head/);
  });
}

test("what counts as a provider's refusal to answer now", () => {
  const t = N.transientRpcError;
  assert.ok(t(rateLimited()));
  assert.ok(t(Object.assign(new Error("x"), { code: -32005 })));
  assert.ok(!t(Object.assign(new Error("x"), { status: 503 })));   // down, not shedding load: not asked again
  assert.ok(!t(new Error("fetch failed")));
  assert.ok(t({ message: "RPC Request failed", cause: { message: "You reached Public endpoint rate limit" } }));
  assert.ok(!t(new Error("lease-gas RPC timeout")));
  assert.ok(!t(new Error("execution reverted")));
  assert.ok(!t(Object.assign(new Error("x"), { status: 400 })));
});
