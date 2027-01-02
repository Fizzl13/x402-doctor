// history.mjs: what happened in a vault, found on a chain that only answers about one block at a time.
import { test } from "node:test";
import assert from "node:assert/strict";
import { pad, zeroAddress } from "viem";
import { firstBlocks, history, newest } from "../history.mjs";
import * as W from "../wallet.mjs";
import * as V from "../vault.mjs";
import { chain } from "./chain.mjs";
import { AgentVaultFactory, HOME, MockToken, SHOP, SHOP2, T0, agent, other, owner, usd, world } from "./world.mjs";

const ANYONE = `0x${"11".repeat(20)}`;
async function setup(rules = { perDay: 3 }) {
  const w = await world({ rules }), t = { w, now: T0 }, answer = chain(w, () => t.now), code = (await w.call(AgentVaultFactory, w.factory, "code")).result;
  t.asked = []; t.hook = () => {};
  t.ask = async (method, params) => { t.asked.push([method, ...params]); return (await t.hook(method, params)) ?? answer(method, params); };
  t.read = () => W.readVault(t.ask, w.vault, { code });
  t.send = async (call) => { const hash = await answer("eth_sendTransaction", [{ from: ANYONE, to: call.to, data: call.data }]); assert.equal((await answer("eth_getTransactionReceipt", [hash])).status, "0x1"); return hash; };
  t.pay = async (n, to = SHOP, value = usd(0.01), by = agent) => { const s = await t.read(); return t.send((await W.payment(s, by, { to, value, n, proof: w.sellers.proof(to) })).call); };
  t.idle = async (blocks) => { for (let i = 0; i < blocks; i++) await t.send({ to: w.token, data: V.call(MockToken.abi, "mint", [HOME, 1n]) }); };
  let sequence = 1; t.list = () => answer.alone(() => { w.now = t.now; return w.publish({ sequence: ++sequence }); }); // the tests of that day, signed
  t.past = async (o) => history(t.ask, await t.read(), o);
  return t;
}
const short = (r) => [r.kind, r.at, r.block];

test("the first block with a yes, for many questions at once, in few rounds and never more than asked at a time", async () => {
  for (const wide of [1, 3, 8]) {
    const where = [1, 2, 77, 78, 50_000, 99_999, 100_000, 100_000]; let now = 0, most = 0, rounds = 0;
    const found = await firstBlocks(async (b) => { most = Math.max(most, ++now); rounds++; await new Promise((r) => setImmediate(r)); now--; return where.map((x) => b >= x); }, where.length, 0, 100_000, wide);
    assert.ok(most <= wide, `${most} at a time`);
    assert.deepEqual(found, where); assert.ok(rounds < 200, `${rounds} questions, ${wide} at a time`);
  }
  assert.deepEqual(await firstBlocks(() => assert.fail("nothing to ask"), 0, 0, 10), []);
  // A node that changes its mind doesn't keep it busy for ever.
  let n = 0; await firstBlocks(async () => [n++ % 2 === 0, n % 3 === 0], 2, 0, 1e6, 4);
});

test("every payment and everything the owner did, with the right amounts, shops and blocks, newest first", async () => {
  const t = await setup(), { w } = t;
  await t.idle(4); t.now += 600;
  const a = await t.pay(0, SHOP, usd(0.01)); await t.idle(3);
  const b = await t.pay(1, SHOP2, usd(0.02)); t.now += V.DAY; await t.idle(5);
  const c = await t.pay(0, SHOP2, usd(0.003)); t.now += 60;
  const s1 = await t.read(), rules = await t.send(W.setRulesCall(s1, owner, { ...s1.rules, perPayment: usd(0.5), perDay: 6 })); await t.idle(2);
  const d = await t.pay(5, SHOP, usd(0.4)); // a number that only the new rules allow, and not the lowest one
  const out = await t.send(W.withdrawCall(await t.read(), owner, { to: HOME, amount: usd(1.5) })); await t.idle(9);
  const next = await t.send(W.changeOwnerCall(await t.read(), owner, other));
  const s2 = await t.read(), stop = await t.send(W.setRulesCall(s2, other, { ...s2.rules, agent: zeroAddress, perPayment: 0n, perDay: 0 }));
  t.now += 3 * V.DAY; await t.idle(3);
  const past = await t.past(), paid = await past.older();
  assert.deepEqual([past.payments, past.from, past.capped], [4, null, false]);
  assert.deepEqual(paid.map((r) => [r.tx, r.to, r.value]), [[d, SHOP, usd(0.4)], [c, SHOP2, usd(0.003)], [b, SHOP2, usd(0.02)], [a, SHOP, usd(0.01)]]);
  assert.deepEqual(past.rows.map((r) => [r.kind, r.tx]), [["rules", stop], ["owner", next], ["withdrawn", out], ["rules", rules], ["made", "before"]]);
  assert.deepEqual([past.rows[0].rules.perDay, past.rows[3].rules.perDay, past.rows[4].rules.perDay, past.rows[4].rules.perPayment], [0, 6, 3, usd(0.05)]);
  assert.deepEqual([past.rows[2].to, past.rows[2].amount, past.rows[2].token.toLowerCase()], [HOME, usd(1.5), w.token]);
  const all = [...past.rows, ...paid].sort(newest);
  assert.deepEqual(all.map((r) => r.tx), [stop, next, out, d, rules, c, b, a, "before"]);
  assert.deepEqual([all[0].at, all[5].at, all[7].at], [T0 + 600 + V.DAY + 60, T0 + 600 + V.DAY, T0 + 600]);
  assert.deepEqual(await past.older(), []);
  for (const [m, x, blockTag] of t.asked) if (m === "eth_getLogs") assert.equal(x.fromBlock, x.toBlock, "one block at a time: a node gives no more than 100"); else if (m === "eth_call") assert.notEqual(blockTag, "latest");
});

test("ten payments at a time, and none twice", async () => {
  const t = await setup({ perDay: 30 });
  const sent = []; for (let n = 0; n < 23; n++) { sent.unshift(await t.pay(n)); t.now += 7; if (n % 4 === 0) await t.idle(1); }
  const past = await t.past(), got = [];
  for (const many of [10, 10, 3, 0]) { const more = await past.older(); assert.equal(more.length, many); got.push(...more.map((r) => r.tx)); }
  assert.equal(past.payments, 23); assert.deepEqual(got, sent);
});

test("two payments in one block: each with its own amount and shop", async () => {
  const t = await setup(); await t.idle(3);
  const a = await t.pay(0, SHOP, usd(0.01)), b = await t.pay(1, SHOP2, usd(0.02)); await t.idle(3);
  // The two blocks as one: in the first nothing happened yet, in the second both, one after the other.
  const real = t.ask, second = Number(BigInt((await real("eth_getBlockByNumber", ["latest", false])).number)) - 3, hex = (n) => `0x${n.toString(16)}`;
  for (const swapped of [false, true]) {
    const both = async (m, [x, tag]) => {
      if (m === "eth_call" && tag === hex(second - 1)) return real(m, [x, hex(second - 2)]);
      if (m !== "eth_getLogs" || x.fromBlock !== hex(second)) return real(m, [x, tag]);
      const logs = await Promise.all([second - 1, second].map((n) => real(m, [{ ...x, fromBlock: hex(n), toBlock: hex(n) }])));
      return (swapped ? logs.reverse() : logs).flatMap((l, i) => l.map((e) => ({ ...e, blockNumber: hex(second), logIndex: hex(Number(BigInt(e.logIndex)) + 10 * i) })));
    };
    const past = await history(both, await t.read()), paid = await past.older();
    assert.deepEqual(new Set(paid.map((p) => p.block)), new Set([second]));
    const should = [[b, SHOP2, usd(0.02)], [a, SHOP, usd(0.01)]];
    assert.deepEqual(paid.map((p) => [p.tx, p.to, p.value]), swapped ? should.reverse() : should);
    // And both in one transaction.
    const once = async (m, q) => { const said = await both(m, q); return m === "eth_getLogs" && q[0].topics ? said.map((l) => ({ ...l, transactionHash: "one" })) : said; };
    assert.deepEqual((await (await history(once, await t.read())).older()).map((p) => [p.tx, p.to, p.value]), (swapped ? [[SHOP, 0.01], [SHOP2, 0.02]] : [[SHOP2, 0.02], [SHOP, 0.01]]).map(([to, n]) => ["one", to, usd(n)]));
  }
});

test("a vault of this very block, and one that nobody used", async () => {
  const t = await setup(), past = await t.past();
  assert.deepEqual(past.rows.map(short), [["made", T0, 1]]); assert.equal(past.payments, 0); assert.deepEqual(await past.older(), []);
});

test("a payment in the first second of a day and in the last one of another", async () => {
  const t = await setup();
  t.now = (Math.floor(T0 / V.DAY) + 1) * V.DAY - 1; const a = await t.pay(0); t.now += 1; const b = await t.pay(0);
  const s = await t.read(); await t.send(W.setRulesCall(s, owner, { ...s.rules, perDay: 0 })); t.now += 1;
  const past = await t.past(); assert.deepEqual((await past.older()).map((r) => r.tx), [b, a]);
});

test("a long past: only the newest steps of the owner, and it says from when", async () => {
  const t = await setup({ perDay: 2 }); await t.pay(0); t.now += V.DAY;
  for (let i = 0; i < 24; i++) { const s = await t.read(); await t.send(W.setRulesCall(s, owner, { ...s.rules, perDay: 3 + i })); t.now += V.DAY / 2; }
  await t.list(); const last = await t.pay(1), past = await t.past();
  assert.equal(past.rows.length, 21); assert.equal(past.rows.at(-1).kind, "made"); // 20 steps, and when it was made
  assert.equal(past.from, past.rows.at(-2).at); // the payment of the first day is before that
  assert.equal(past.rows.at(-2).before.perDay, past.rows.at(-2).rules.perDay - 1); // also of the oldest one here it is known what it changed
  assert.deepEqual((await past.older()).map((r) => r.tx), [last]);
});

test("rules from a step that is too old to show still count for the payments after it", async () => {
  const t = await setup({ perDay: 1 }); const s = await t.read(); await t.send(W.setRulesCall(s, owner, { ...s.rules, perDay: 10 }));
  for (let i = 0; i < 20; i++) await t.send(W.withdrawCall(await t.read(), owner, { to: HOME, amount: 1n }));
  t.now += 2 * V.DAY; await t.list(); const sent = []; for (let n = 0; n < 5; n++) sent.unshift(await t.pay(n));
  const s2 = await t.read(); await t.send(W.setRulesCall(s2, owner, { ...s2.rules, perDay: 2 }));
  const past = await t.past(); assert.equal(past.payments, 5); assert.deepEqual((await past.older()).map((r) => r.tx), sent);
  assert.deepEqual([past.rows[0].before.perDay, past.rows[0].rules.perDay], [10, 2]);
});

test("a step in the very block that made the vault doesn't count as the rules before the oldest step shown", async () => {
  const t = await setup({ perDay: 1 }), rules = async (perDay) => { const s = await t.read(); return t.send(W.setRulesCall(s, owner, { ...s.rules, perDay })); };
  await rules(2); await rules(10); for (let i = 0; i < 21; i++) await t.send(W.withdrawCall(await t.read(), owner, { to: HOME, amount: 1n }));
  const sent = []; for (let n = 0; n < 5; n++) sent.unshift(await t.pay(n));
  // The block that made the vault and the one with the first change (3) as one: before it there is no vault.
  const ask = async (m, p) => (m === "eth_call" && ["0x1", "0x2"].includes(p[1]) ? "0x" : m === "eth_getLogs" && p[0].fromBlock === "0x3" ? [...await t.ask(m, [{ ...p[0], fromBlock: "0x1", toBlock: "0x1" }]), ...(await t.ask(m, p)).map((l) => ({ ...l, logIndex: `0x${(Number(BigInt(l.logIndex)) + 9).toString(16)}` }))] : t.ask(m, p));
  const past = await history(ask, await t.read()); assert.equal(past.payments, 5); assert.deepEqual((await past.older()).map((r) => r.tx), sent);
  assert.deepEqual([past.rows.length, past.rows.at(-1).kind, past.rows.at(-1).rules.perDay], [21, "made", 1]);
});

test("a day with more steps than are shown: what came before the oldest of them is left out, and the time is that step's", async () => {
  const t = await setup({ perDay: 9 }), sent = [];
  for (let i = 0; i < 30; i++) { if (i % 5 === 0) sent.unshift([i, await t.pay(i / 5)]); t.now += 60; await t.send(W.withdrawCall(await t.read(), owner, { to: HOME, amount: 1n })); }
  const past = await t.past(), after = sent.filter(([i]) => i > 10); assert.equal(after.length, 3); // the steps 10 … 29 are here
  assert.equal(past.rows.length, 21); assert.equal(past.from, past.rows.at(-2).at); assert.equal(past.payments, 3);
  assert.deepEqual((await past.older()).map((r) => r.tx), after.map(([, tx]) => tx));
});

test("another vault that used the same number in the same block is not taken for this one", async () => {
  const t = await setup(), a = await t.pay(0, SHOP, usd(0.01)), s = await t.read(), its = pad(s.vault.toLowerCase()), not = pad("0xdead");
  for (const first of [true, false]) {
    const ask = async (m, p) => {
      const said = await t.ask(m, p); if (m !== "eth_getLogs" || !p[0].topics) return said;
      const else_ = said.map((l) => ({ ...l, transactionHash: first ? "else" : l.transactionHash, logIndex: `0x${(Number(BigInt(l.logIndex)) + (first ? 0 : 20)).toString(16)}`, topics: l.topics.map((x) => (x === its ? not : x)), data: l.data === "0x" ? "0x" : pad("0x63") }));
      return first ? [...else_, ...said] : [...said, ...else_];
    };
    assert.deepEqual((await (await history(ask, s)).older()).map((r) => [r.tx, r.value]), [[a, usd(0.01)]]);
  }
  for (const [m, p] of t.asked) if (m === "eth_getLogs" && p.topics) assert.equal(p.topics[1], its, "a node is only asked about this vault");
});

test("rules with another token are told", async () => {
  const t = await setup(), s = await t.read(); assert.equal((await t.past()).others, false);
  await t.send(W.setRulesCall(s, owner, { ...s.rules, token: t.w.token2 })); const s2 = await t.read(); await t.send(W.setRulesCall(s2, owner, s.rules));
  const past = await t.past(); assert.equal(past.others, true); assert.deepEqual(past.rows.map((r) => r.before?.token.toLowerCase()), [t.w.token2.toLowerCase(), s.rules.token.toLowerCase(), undefined]);
});

test("a hiccup while asking for older payments is over at the next try", async () => {
  const t = await setup(); await t.pay(0); const past = await t.past(); let bad = true;
  t.hook = (m, [b]) => { if (bad && m === "eth_getBlockByNumber" && b !== "latest") throw new Error("hiccup"); };
  await assert.rejects(past.older(), /hiccup/); bad = false; assert.equal((await past.older()).length, 1);
});

test("rules with room for very many payments a day cost a few questions, and it says what was not looked at", async () => {
  const t = await setup({ perDay: 4_000_000_000 }); await t.pay(0); t.now += 9 * V.DAY; await t.list(); const b = await t.pay(3); t.asked.length = 0;
  const past = await t.past(); assert.equal(past.capped, true); assert.equal(past.payments, 1);
  assert.equal(past.from, (Math.floor(t.now / V.DAY) - 4) * V.DAY); assert.deepEqual((await past.older()).map((r) => r.tx), [b]);
  assert.ok(t.asked.length < 60, `${t.asked.length} questions`);
});

test("a node that misses a part gives no half story", async () => {
  const t = await setup(); await t.pay(0); const s = await t.read(); await t.send(W.withdrawCall(s, owner, { to: HOME, amount: usd(1) }));
  const again = /doesn't have all of this vault's past/;
  t.hook = (m, [a]) => (m === "eth_getLogs" ? [] : undefined); await assert.rejects(t.past(), again);
  t.hook = (m, [a]) => (m === "eth_getLogs" && a.address.toLowerCase() === t.w.vault.toLowerCase() && a.fromBlock !== "0x1" ? [] : undefined); await assert.rejects(t.past(), again);
  t.hook = (m, [a]) => (m === "eth_getLogs" && a.topics ? [] : undefined); await assert.rejects((await t.past()).older(), again);
  t.hook = (m, [a]) => (m === "eth_call" && /^0xca11/i.test(a.to) ? "0x" : undefined); await assert.rejects(t.past(), again);
  t.hook = (m, p) => (m === "eth_getBlockByNumber" && p[0] !== "latest" ? null : undefined);
  const real = t.ask; await assert.rejects(history(async (m, p) => (m === "eth_getBlockByNumber" && p[0] !== "latest" ? null : real(m, p)), s), again);
});
