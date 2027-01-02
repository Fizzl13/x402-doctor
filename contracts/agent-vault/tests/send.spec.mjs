// lib/vault-send.js of x402 Doctor against the contracts in the EVM in memory: what it sends for an owner, and everything it must refuse.
// It needs the packages of the repository's root (npm ci there). No network, no real key.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { zeroAddress } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { BADGE } from "../abis.mjs";
import * as V from "../vault.mjs";
import * as W from "../wallet.mjs";
import { chain } from "./chain.mjs";
import { AgentVault, AgentVaultFactory, CROOK, HOME, MockToken, agent, other, owner, usd, world } from "./world.mjs";

const { createVaultSend, SendError, A_VISITOR, A_DAY, GAS_CAP, BADGES_A_DAY } = createRequire(import.meta.url)("../../../lib/vault-send.js");
const salt = (n) => `0x${n.toString(16).padStart(64, "0")}`;
async function scene({ sanctions, key = generatePrivateKey(), hook = () => {}, ...more } = {}) {
  const w = await world(), code = (await w.call(AgentVaultFactory, w.factory, "code")).result, node = chain(w), sent = [], x = { w, code, node, hook, balance: 10n ** 16n, sent, lost: null };
  w.now = Math.floor(Date.now() / 1000);
  const fetchImpl = async (url, init) => {
    const { id, method, params } = JSON.parse(init.body);
    try {
      const said = await x.hook(method, params, url); if (said !== undefined) return Response.json({ id, result: said });
      if (method === "eth_getBalance") return Response.json({ id, result: `0x${x.balance.toString(16)}` });
      const result = await node(method, params); if (method === "eth_sendRawTransaction") sent.push(result);
      return Response.json({ id, result });
    } catch (e) { if (e.silent) throw e; return Response.json({ id, error: { code: e.code ?? -32000, message: e.message, data: e.data } }); }
  };
  x.clock = Date.now();
  x.fizzl = createVaultSend({ env: { VAULT_SEND_KEY: key }, fetchImpl, sanctions, contracts: { factory: w.factory, list: w.list, code, badge: w.badge }, pauseMs: 1, now: () => x.clock, ...more });
  x.rules = (o = {}) => W.rulesOf({ agent: agent.address, list: w.list, perPayment: usd(0.05), perDay: 20, ...o });
  x.make = (n = 1, o = {}, by = owner) => W.createCall({ factory: w.factory, code, owner: by, rules: x.rules(o), salt: salt(n) });
  x.read = (v) => W.readVault(node, v, { code });
  return x;
}
const refused = async (p, code) => assert.rejects(p, (e) => { assert.ok(e instanceof SendError, e.stack); assert.equal(e.code, code, e.message); return true; });
const list = (...bad) => ({ enabled: true, ready: async () => ({}), check: (a) => ({ listed: bad.some((b) => b.toLowerCase() === a.toLowerCase()), entries: [] }) });

test("an owner without a wallet: a vault, new rules, a withdrawal and a new owner, all sent by the server", async () => {
  const x = await scene({ sanctions: list() }), { vault, to, data } = x.make();
  assert.deepEqual((await x.fizzl.status()).open, true);
  const r = await x.fizzl.send({ to, data }, "me"); assert.equal(r.vault.toLowerCase(), vault.toLowerCase()); assert.match(r.transaction, /^0x[0-9a-f]{64}$/);
  let s = await x.read(vault); assert.deepEqual([s.rules.perDay, s.ownerHash], [20, owner.hash]);
  assert.deepEqual([(await x.fizzl.send({ to, data }, "me")).already, x.sent.length], [true, 1], "the same vault once more costs nothing");
  await x.w.call(MockToken, x.w.token, "mint", [vault, usd(5)]);
  await x.fizzl.send(W.setRulesCall(s, owner, { ...s.rules, perDay: 0 })); s = await x.read(vault); assert.equal(s.rules.perDay, 0);
  await x.fizzl.send(W.withdrawCall(s, owner, { to: HOME, amount: usd(2) })); s = await x.read(vault); assert.deepEqual([s.balance, await x.w.balance(HOME)], [usd(3), usd(2)]);
  await x.fizzl.send(W.changeOwnerCall(s, owner, other)); assert.equal((await x.read(vault)).ownerHash, other.hash);
  assert.equal(x.sent.length, 4);
});

test("nothing but what an owner signed, for our own contracts, and nothing X Layer would refuse", async () => {
  const x = await scene(), { vault, to, data } = x.make(); await x.fizzl.send({ to, data }); const s = await x.read(vault), n = x.sent.length;
  const stop = W.setRulesCall(s, owner, { ...s.rules, perDay: 0 });
  for (const bad of [undefined, {}, { to }, { to, data: "0x" }, { to, data: `${data}00` }, { to, data: data.slice(0, -2) }, { to: vault, data }, { to, data: stop.data }, { to: "0x12", data }, { to, data: `0x${"00".repeat(20000)}` },
    { to: vault, data: V.call(AgentVault.abi, "setup", [s.ownerHash, s.rules]) }, { to: x.w.token, data: V.call(MockToken.abi, "transfer", [CROOK, 1n]) }]) await refused(x.fizzl.send(bad), "bad_call");
  await refused(x.fizzl.send({ to: CROOK, data: stop.data }), "not_a_vault"); await refused(x.fizzl.send({ to: x.w.token, data: stop.data }), "not_a_vault");
  // Another list, another token: a vault of somebody else's making.
  const odd = { ...x.rules(), list: CROOK }, sign = (rules) => ({ to, data: V.call(AgentVaultFactory.abi, "create", [rules, salt(9), owner.publicKey, owner.sign(V.createMessage({ chainId: V.X_LAYER, factory: to, ownerHash: owner.hash, rules, salt: salt(9) }))]) });
  await refused(x.fizzl.send(sign(odd)), "other_rules"); await refused(x.fizzl.send(sign({ ...x.rules(), token: x.w.token2 })), "other_rules");
  await refused(x.fizzl.send(W.withdrawCall(s, owner, { to: HOME, amount: 1n, what: x.w.token2 })), "other_token");
  // Signed by somebody else, for too much, too late, or changed on the way.
  await refused(x.fizzl.send(W.setRulesCall({ ...s, ownerHash: other.hash }, other, { ...s.rules, perDay: 9 })), "refused");
  await refused(x.fizzl.send(W.withdrawCall(s, owner, { to: HOME, amount: usd(1) })), "refused");
  await refused(x.fizzl.send(W.setRulesCall({ ...s, now: s.now - 3600 }, owner, { ...s.rules, perDay: 9 })), "refused");
  await x.w.call(MockToken, x.w.token, "mint", [vault, usd(5)]);
  const out = W.withdrawCall(s, owner, { to: HOME, amount: usd(1) }), turned = out.data.toLowerCase().replace(HOME.slice(2).toLowerCase(), CROOK.slice(2).toLowerCase());
  assert.notEqual(turned, out.data); await refused(x.fizzl.send({ to: vault, data: turned }), "refused");
  assert.equal(x.sent.length, n, "none of these cost anything"); assert.equal(await x.w.balance(CROOK), 0n);
});

test("no money to an address on the sanctions list, and without a list to nobody", async () => {
  const x = await scene({ sanctions: list(CROOK) }), { vault, to, data } = x.make(); await x.fizzl.send({ to, data }); await x.w.call(MockToken, x.w.token, "mint", [vault, usd(5)]);
  const s = await x.read(vault); await refused(x.fizzl.send(W.withdrawCall(s, owner, { to: CROOK, amount: usd(1) })), "sanctioned");
  await refused(x.fizzl.send(x.make(2, { agent: CROOK })), "sanctioned"); await refused(x.fizzl.send(W.setRulesCall(s, owner, { ...s.rules, agent: CROOK })), "sanctioned");
  await x.fizzl.send(W.withdrawCall(s, owner, { to: HOME, amount: usd(1) })); assert.equal(await x.w.balance(HOME), usd(1));
  const y = await scene({ sanctions: { enabled: true, ready: async () => null, check: () => null } }); await refused(y.fizzl.send(y.make()), "no_list");
  // Stopping an agent names nobody: that goes on without a list.
  const z = await scene({ sanctions: { enabled: true, ready: async () => null, check: () => null } }), made = z.make(); await z.w.call(AgentVaultFactory, z.w.factory, "create", [z.rules(), salt(1), owner.publicKey, owner.sign(V.createMessage({ chainId: V.X_LAYER, factory: z.w.factory, ownerHash: owner.hash, rules: z.rules(), salt: salt(1) }))]);
  let t = await z.read(made.vault); await refused(z.fizzl.send(W.setRulesCall(t, owner, { ...t.rules, perDay: 3 })), "no_list");
  await z.fizzl.send(W.setRulesCall(t, owner, { ...t.rules, perDay: 0 })); t = await z.read(made.vault); assert.equal(t.rules.perDay, 0);
  await z.fizzl.send(W.setRulesCall(t, owner, { ...t.rules, agent: zeroAddress })); assert.equal((await z.read(made.vault)).rules.agent, zeroAddress);
});

test("it stops at a number a visitor and a day, when the account runs low, when gas is dear, and without a key", async () => {
  const x = await scene(); let first;
  for (let n = 0; n < A_VISITOR; n++) { const r = await x.fizzl.send(x.make(n + 1), "one"); first ??= r.vault; }
  await refused(x.fizzl.send(x.make(99), "one"), "used_up"); assert.equal(x.sent.length, A_VISITOR);
  await x.fizzl.send(x.make(100), "two"); // somebody else still can
  const s = await x.read(first); await refused(x.fizzl.send(W.setRulesCall(s, owner, { ...s.rules, perDay: 9 }), "one"), "used_up");
  await x.fizzl.send(W.setRulesCall(s, owner, { ...s.rules, perDay: 0 }), "one"); assert.equal((await x.read(first)).rules.perDay, 0, "an agent can still be stopped");
  x.clock += 86_400_000; await x.fizzl.send(x.make(101), "one"); // a new day
  x.hook = (m) => (m === "eth_gasPrice" ? "0x3b9aca00" : undefined); await refused(x.fizzl.send(x.make(102), "two"), "too_dear");
  x.hook = (m) => (m === "eth_estimateGas" ? `0x${GAS_CAP.toString(16)}` : undefined); await refused(x.fizzl.send(x.make(102), "two"), "too_dear");
  x.hook = () => {}; x.balance = 1000n; x.clock += 61_000; await refused(x.fizzl.send(x.make(102), "two"), "closed"); assert.deepEqual(await x.fizzl.status(), { open: false, why: "closed" });
  const sent = x.sent.length; for (const key of ["", "  ", "nonsense", `0x${"0".repeat(64)}`]) { const y = await scene({ key }); assert.deepEqual(await y.fizzl.status(), { open: false, why: "off" }); await refused(y.fizzl.send(y.make()), "off"); }
  assert.equal(x.sent.length, sent); assert.ok(A_DAY >= 100);
});

test("many at once go one after the other, each with its own number; too many are turned away", async () => {
  const x = await scene(), all = await Promise.allSettled(Array.from({ length: 9 }, (_, i) => x.fizzl.send(x.make(i + 1), `v${i}`)));
  const ok = all.filter((r) => r.status === "fulfilled"); assert.equal(ok.length, 6); assert.equal(new Set(ok.map((r) => r.value.transaction)).size, 6);
  for (const r of all.slice(6)) assert.equal(r.reason.code, "busy"); for (const r of ok) assert.ok(await x.read(r.value.vault));
});

test("the next one goes out only when the last one is in a block", async () => {
  const x = await scene(), seen = []; let early = 5;
  x.hook = (m) => { if (m === "eth_sendRawTransaction") seen.push("send"); if (m === "eth_getTransactionReceipt") { seen.push("look"); if (early-- > 0) return null; } };
  const both = await Promise.all([x.fizzl.send(x.make(1), "one"), x.fizzl.send(x.make(2), "two")]); assert.equal(new Set(both.map((r) => r.transaction)).size, 2);
  assert.deepEqual(seen.slice(0, 8), ["send", ...Array(6).fill("look"), "send"]);
});

test("a node that loses its answer, is a block behind or is silent: sent once, or not at all", async () => {
  const silent = () => { throw Object.assign(new Error("no network"), { silent: true }); };
  // The first node takes it and says nothing; the second knows it already.
  const x = await scene(); let took = 0; const url0 = (u) => u.includes("rpc.xlayer.tech");
  x.hook = async (m, p, u) => { if (m === "eth_sendRawTransaction" && took === 0 && url0(u)) { took = 1; x.hook = async (m2) => { if (m2 === "eth_sendRawTransaction" && took === 1) { took = 2; throw new Error("already known"); } }; silent(); } };
  const a = await x.fizzl.send(x.make()); assert.match(a.transaction, /^0x/);
  // Behind: the number of the last one once more, then the right one.
  const y = await scene(); await y.fizzl.send(y.make(1)); let asked = 0; y.hook = (m) => (m === "eth_getTransactionCount" && asked++ === 0 ? "0x0" : undefined);
  const b = await y.fizzl.send(y.make(2)); assert.ok(await y.read(b.vault)); assert.equal(asked, 2);
  y.hook = (m) => (m === "eth_getTransactionCount" ? "0x0" : undefined); await refused(y.fizzl.send(y.make(3)), "busy");
  y.hook = () => silent(); await refused(y.fizzl.send(y.make(4)), "chain_unreachable"); assert.deepEqual(await (await scene()).fizzl.status().then((s) => s.open), true);
  const z = await scene(); z.hook = () => silent(); assert.deepEqual(await z.fizzl.status(), { open: false, why: "chain_unreachable" });
  // The turn goes on after a failure.
  y.hook = () => {}; assert.ok(await y.read((await y.fizzl.send(y.make(5))).vault));
});

test("the account that pays has a key of this server and appears in no answer but the chain's", async () => {
  const key = generatePrivateKey(), x = await scene({ key }); const r = await x.fizzl.send(x.make());
  assert.equal(x.fizzl.address, privateKeyToAccount(key).address);
  assert.ok(!JSON.stringify([r, await x.fizzl.status()]).includes(key.slice(2, 20)));
});

// ---- what the first review found

const silent = () => { throw Object.assign(new Error("no network"), { silent: true }); }, first = (u) => u.includes("rpc.xlayer.tech");
const funded = async (x, o = {}) => { const { vault, to, data } = x.make(1, o); await x.fizzl.send({ to, data }, "maker"); await x.w.call(MockToken, x.w.token, "mint", [vault, usd(5)]); return vault; };

test("a withdrawal whose answer got lost is found again, not signed a second time", async () => {
  const x = await scene(), vault = await funded(x), s = await x.read(vault), n = x.sent.length; let lost = false; const offered = [];
  // The first node takes it and says nothing, and knows nothing of it afterwards; the second has it in a block already.
  x.hook = async (m, p, u) => {
    if (m === "eth_sendRawTransaction") { offered.push(p[0]); if (first(u) && !lost) { lost = true; await x.node(m, p); silent(); } throw new Error("nonce too low"); }
    if (lost && first(u) && m === "eth_getTransactionByHash") return null;
  };
  const r = await x.fizzl.send(W.withdrawCall(s, owner, { to: HOME, amount: usd(5) }), "me"); x.hook = () => {};
  assert.equal(new Set(offered).size, 1); assert.equal(await x.w.balance(HOME), usd(5)); assert.equal((await x.node("eth_getTransactionReceipt", [r.transaction])).status, "0x1"); assert.equal(x.sent.length, n);
});

test("no clear answer and not to be found: it says that it may have been sent, and only once", async () => {
  const x = await scene(), vault = await funded(x), s = await x.read(vault); let offered = 0;
  x.hook = (m) => { if (m === "eth_sendRawTransaction") { offered++; throw new Error("internal error"); } if (m === "eth_getTransactionByHash") return null; };
  await assert.rejects(x.fizzl.send(W.withdrawCall(s, owner, { to: HOME, amount: usd(1) }), "me"), (e) => e.code === "unclear" && /may have been sent/.test(e.message) && !/Nothing was sent/.test(e.message)); assert.equal(offered, 2);
});

test("a clear refusal of every node is no transaction", async () => {
  const x = await scene(); x.hook = (m) => { if (m === "eth_sendRawTransaction") throw new Error("insufficient funds for gas * price + value"); };
  await refused(x.fizzl.send(x.make(), "me"), "closed"); assert.equal(x.sent.length, 0); assert.deepEqual(await x.fizzl.status(), { open: false, why: "closed" });
  x.hook = () => {}; x.clock += 61_000; await x.fizzl.send(x.make(), "me"); assert.equal(x.sent.length, 1);
});

test("one visitor has one place, what can't go through has none, and there is one left for who stops an agent", async () => {
  const x = await scene(), vault = await funded(x), s = await x.read(vault); let go; const gate = new Promise((r) => { go = r; });
  x.hook = (m) => (m === "eth_gasPrice" ? gate.then(() => undefined) : undefined);
  const all = Array.from({ length: 6 }, (_, i) => x.fizzl.send(x.make(i + 10), `v${i}`)); await new Promise((r) => setTimeout(r, 300));
  await refused(x.fizzl.send(x.make(20), "v0"), "busy"); await refused(x.fizzl.send(x.make(21), "late"), "busy");
  await assert.rejects(x.fizzl.send(x.make(20), "v0"), /still on its way/); // not because it is full
  await refused(x.fizzl.send({ to: CROOK, data: W.setRulesCall(s, owner, { ...s.rules, perDay: 0 }).data }, "junk"), "not_a_vault"); await refused(x.fizzl.send(W.withdrawCall({ ...s, ownerHash: other.hash }, other, { to: CROOK, amount: 1n }), "junk"), "refused");
  const stop = x.fizzl.send(W.setRulesCall(s, owner, { ...s.rules, perDay: 0 }), "v1"); await new Promise((r) => setTimeout(r, 300)); go();
  await Promise.all([...all, stop]); assert.equal((await x.read(vault)).rules.perDay, 0);
  await x.fizzl.send(x.make(20), "v0"); // its place is free again
});

test("the day has an end for everybody, and stopping an agent a number of its own", async () => {
  const x = await scene({ aDay: 2 }), vault = await funded(x); await x.fizzl.send(x.make(2), "b"); await refused(x.fizzl.send(x.make(3), "c"), "used_up"); assert.deepEqual(await x.fizzl.status(), { open: false, why: "used_up" });
  let s = await x.read(vault); await x.fizzl.send(W.setRulesCall(s, owner, { ...s.rules, perDay: 0 }), "c"); s = await x.read(vault); assert.equal(s.rules.perDay, 0);
  await refused(x.fizzl.send(W.setRulesCall(s, owner, { ...s.rules, perPayment: 0n }), "d"), "used_up"); // stopped already: a change like any other
  assert.equal(x.sent.length, 3);
});

test("one that never gets into a block holds the others up for a while, not for ever, and who waited too long is not sent", async () => {
  const x = await scene({ landsMs: 60 }); x.hook = (m) => (m === "eth_getTransactionReceipt" ? null : undefined);
  const t = Date.now(); await Promise.all([x.fizzl.send(x.make(1), "a"), x.fizzl.send(x.make(2), "b")]); assert.ok(Date.now() - t >= 60 && Date.now() - t < 3000); assert.equal(x.sent.length, 2);
  const y = await scene({ landsMs: 1600, patienceMs: 800 }); y.hook = x.hook; const [, late] = await Promise.allSettled([y.fizzl.send(y.make(1), "a"), y.fizzl.send(y.make(2), "b")]);
  assert.equal(late.reason?.code, "busy"); assert.equal(y.sent.length, 1);
});

// ---- what the second review found

test("everybody's number has nothing to do with stopping an agent", async () => {
  const x = await scene({ aDay: 3 }), stopAt = async (i) => { const { vault, to, data } = x.make(i); await x.fizzl.send({ to, data }, `m${i}`); const s = await x.read(vault); return W.setRulesCall(s, owner, { ...s.rules, perDay: 0 }); };
  const calls = [await stopAt(1), await stopAt(2), await stopAt(3)]; await refused(x.fizzl.send(x.make(4), "late"), "used_up"); for (const [i, c] of calls.entries()) await x.fizzl.send(c, `s${i}`); assert.equal(x.sent.length, 6);
  // And the other way round: stopping takes nothing from who makes a vault.
  const y = await scene({ aDay: 2 }), { vault, to, data } = y.make(1); await y.fizzl.send({ to, data }, "a"); const s = await y.read(vault); await y.fizzl.send(W.setRulesCall(s, owner, { ...s.rules, perDay: 0 }), "a"); await y.fizzl.send(y.make(2), "b");
});

test("\"nonce too low\" of a node that passed it on: it is found, and not signed again", async () => {
  const x = await scene(), offered = new Set(); x.hook = async (m, p, u) => { if (m === "eth_sendRawTransaction") { offered.add(p[0]); if (first(u)) await x.node(m, p); throw new Error("nonce too low"); } };
  const r = await x.fizzl.send(x.make(1), "a"); assert.equal(offered.size, 1); assert.equal((await x.node("eth_getTransactionReceipt", [r.transaction])).status, "0x1");
});

test("a withdrawal of nothing is not sent", async () => {
  const x = await scene(), vault = await funded(x), s = await x.read(vault); await refused(x.fizzl.send(W.ownerCall(s, owner, "withdraw", [W.zeroAddress, HOME, 0n], W.V.actions.withdraw(W.zeroAddress, HOME, 0n)), "me"), "nothing");
});

// ---- what the third review found

test("the last of the OKB is for stopping agents", async () => {
  const x = await scene(), vault = await funded(x), s = await x.read(vault); x.balance = 10n ** 14n; x.clock += 61_000; await refused(x.fizzl.send(x.make(2), "b"), "closed"); assert.deepEqual(await x.fizzl.status(), { open: false, why: "closed" });
  await x.fizzl.send(W.setRulesCall(s, owner, { ...s.rules, perDay: 0 }), "c"); assert.equal((await x.read(vault)).rules.perDay, 0);
  const y = await scene(), v = await funded(y), r = await y.read(v); y.balance = 10n ** 9n; y.clock += 61_000; await refused(y.fizzl.send(W.setRulesCall(r, owner, { ...r.rules, perDay: 0 }), "c"), "closed");
});

// ---- badges (VaultBadge)

const HIS = privateKeyToAccount(`0x${"77".repeat(32)}`), HERS = privateKeyToAccount(`0x${"88".repeat(32)}`);
const claims = async (x, vault, who = HIS, by = owner) => { const s = await x.read(vault), there = await W.readBadge(x.node, x.w.badge, vault), { types, ...d } = JSON.parse(W.badgeAsk(s, there, who.address)); return W.badgeCall(s, there, by, who.address, await who.signTypedData({ ...d, types: { Badge: types.Badge } })); };
const drops = async (x, vault) => W.dropBadgeCall(await x.read(vault), await W.readBadge(x.node, x.w.badge, vault), owner);
const made = async (x, n = 1, who = "me") => { const { vault, to, data } = x.make(n); await x.fizzl.send({ to, data }, who); return vault; };

test("a badge: the server puts it in a wallet that agreed, moves it and takes it back", async () => {
  const x = await scene({ sanctions: list() }), vault = await made(x), at = () => W.readBadge(x.node, x.w.badge, vault);
  assert.deepEqual((await x.fizzl.status()).sends, ["create", "setRules", "withdraw", "changeOwner", "claim", "drop"]);
  const r = await x.fizzl.send(await claims(x, vault), "me"); assert.deepEqual([r.sent, r.vault.toLowerCase()], ["claim", vault.toLowerCase()]);
  assert.deepEqual([(await at()).holder, (await at()).current], [HIS.address, true]);
  await refused(x.fizzl.send(await claims(x, vault), "me"), "refused"); // it has it already
  await x.fizzl.send(await claims(x, vault, HERS), "me"); assert.equal((await at()).holder, HERS.address);
  assert.equal((await x.fizzl.send(await drops(x, vault), "me")).sent, "drop"); assert.equal((await at()).holder, null);
  await refused(x.fizzl.send(await drops(x, vault), "me"), "refused");
  assert.equal(x.sent.length, 4);
});

test("no badge that one of the two didn't sign, for no vault, for a listed wallet, or with anything hidden in it", async () => {
  const x = await scene({ sanctions: list(HERS.address) }), vault = await made(x), good = await claims(x, vault), n = x.sent.length;
  await refused(x.fizzl.send(await claims(x, vault, HERS), "me"), "sanctioned");
  const wrong = V.call(BADGE, "claim", [vault, HIS.address, `0x${"12".repeat(65)}`, { deadline: 9999999999n, publicKey: owner.publicKey, signature: `0x${"12".repeat(3309)}` }]);
  await refused(x.fizzl.send({ to: x.w.badge, data: wrong }, "me"), "refused");
  await refused(x.fizzl.send({ to: x.w.badge, data: `${good.data}00` }, "me"), "bad_call");
  await refused(x.fizzl.send({ to: vault, data: good.data }, "me"), "bad_call"); // a badge's call at a vault
  for (const [fn, args] of [["giveUp", [vault]], ["transferFrom", [HIS.address, HERS.address, 1n]]]) await refused(x.fizzl.send({ to: x.w.badge, data: V.call(BADGE, fn, args) }, "me"), "bad_call");
  const nowhere = V.call(BADGE, "drop", [CROOK, { deadline: 9999999999n, publicKey: owner.publicKey, signature: `0x${"12".repeat(3309)}` }]);
  await refused(x.fizzl.send({ to: x.w.badge, data: nowhere }, "me"), "not_a_vault");
  assert.equal(x.sent.length, n);
  await x.fizzl.send(good, "me");
});

test("badges have a number a day of their own, and leave the rest for vaults", async () => {
  const x = await scene(), vault = await made(x, 1, "maker");
  for (let i = 0; i < BADGES_A_DAY; i++) await x.fizzl.send(await (i % 2 ? drops(x, vault) : claims(x, vault)), `v${i}`);
  await refused(x.fizzl.send(await claims(x, vault), "late"), "badges_used_up");
  await made(x, 2, "late");
  x.clock += 86_400_000; await x.fizzl.send(await claims(x, vault), "late");
});

test("without a badge contract it sends none", async () => {
  const x = await scene(), vault = await made(x), call = await claims(x, vault);
  const old = createVaultSend({ env: { VAULT_SEND_KEY: generatePrivateKey() }, fetchImpl: async (_u, i) => { const { id, method, params } = JSON.parse(i.body); return Response.json({ id, result: method === "eth_getBalance" ? "0x38d7ea4c68000" : await x.node(method, params) }); }, contracts: { factory: x.w.factory, list: x.w.list, code: x.code }, pauseMs: 1 });
  assert.deepEqual((await old.status()).sends, ["create", "setRules", "withdraw", "changeOwner"]);
  await refused(old.send(call, "me"), "bad_call");
});
