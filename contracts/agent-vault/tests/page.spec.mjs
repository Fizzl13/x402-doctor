// The page /vault as a person uses it, without a browser: its own script and bundle against the real bytecode in memory, with a page that is
// only the elements it asks for, a stand-in wallet, and a node that can be slow, silent or lie. What it looks like is tried by hand.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import { decodeFunctionData, decodeFunctionResult, encodeFunctionResult, hexToBytes, toFunctionSelector } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import * as V from "../vault.mjs";
import * as W from "../wallet.mjs";
import { chain, listAnswer } from "./chain.mjs";
import { AgentVault, AgentVaultFactory, HOME, MockToken, SHOP, Trap, agent as demoAgent, owner as demoOwner, thief, usd, world } from "./world.mjs";

const file = (f) => readFileSync(new URL(`../../../public/${f}`, import.meta.url), "utf8");
const HTML = file("vault.html"), JS = new vm.Script(file("vault.js")), BUNDLE = new vm.Script(file("vendor/agent-vault.js"));
const TO = "0x1111111111111111111111111111111111111111", BAD = "0xbad0000000000000000000000000000000000bad";

class Txt { constructor(t) { this.textContent = String(t); } toString() { return this.textContent; } } // as in a browser: every text is a node of its own
const node = (k) => (k instanceof El || k instanceof Txt ? k : new Txt(k));
class El {
  constructor(tag, page) { Object.assign(this, { tag, page, kids: [], attrs: {}, hidden: false, disabled: false, v: "", className: "", files: null, classList: { add() {} } }); }
  get value() { return this.v; } set value(x) { this.v = String(x); } // as in a browser: always text
  get textContent() { return this.kids.map((k) => k.textContent).join(""); }
  set textContent(t) { this.kids = [node(t)]; }
  get childElementCount() { return this.kids.filter((k) => k instanceof El).length; }
  append(...k) { this.kids.push(...k.map(node)); } replaceChildren(...k) { this.kids = k.map(node); } get childNodes() { return this.kids; }
  setAttribute(n, v) { this.attrs[n] = v; } getAttribute(n) { return this.attrs[n] ?? null; }
  remove() {} scrollIntoView() {} focus() { this.page.focused = this; }
  click() { if (this.download) this.page.log.push({ saved: this.download, text: this.href.text }); }
}
async function open({ hash = "", hook = () => {}, server, refuse, wallet: has = true, sender = null } = {}) {
  const w = await world({ rules: { perPayment: usd(0.01), perDay: 3 } }), answer = chain(w);
  w.now = Math.floor(Date.now() / 1000);
  await w.publish({ sequence: 2, scanDay: Math.floor(w.now / V.DAY) });
  await w.call(MockToken, w.token, "mint", [HOME, usd(100)]);
  const code = (await w.call(AgentVaultFactory, w.factory, "code")).result, p = { w, code, log: [], hook, chainId: "0xc4", refuse, sender, posts: [] };
  const els = new Map([...HTML.matchAll(/<(\w+)\b([^>]*?)\bid="([^"]+)"([^>]*)>/g)].map(([, tag, a, id, b]) => { const e = new El(tag, p); e.hidden = /\bhidden\b/.test(a + b); e.disabled = /\bdisabled\b/.test(a + b); e.value = /\bvalue="([^"]*)"/.exec(a + b)?.[1] ?? ""; return [id, e]; }));
  const $ = p.$ = (id) => els.get(id) ?? assert.fail(`no #${id}`), json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers });
  p.text = (id) => $(id).textContent;
  p.press = async (id) => { const e = $(id); if (e.disabled) return; await (e.onclick ?? e.onsubmit)({ preventDefault() {} }); };
  p.give = async (id, text) => { $(id).files = [{ text: async () => text }]; await $(id).onchange(); };
  p.sent = () => p.log.filter((l) => l.sent).map((l) => l.sent); p.saved = () => p.log.filter((l) => l.saved);
  const wallet = { request: async ({ method, params }) => {
    if (method === "eth_chainId") return p.chainId;
    if (method === "eth_sendTransaction") { if (p.refuse) throw Object.assign(new Error("no"), { code: 4001 }); p.before?.(params[0]); p.log.push({ sent: params[0] }); }
    if (method === "eth_signTypedData_v4" && p.sign) return p.sign(() => answer(method, params));
    return answer(method, params);
  } };
  const box = vm.createContext({ TextEncoder, TextDecoder, crypto, AbortSignal, Response, console, location: { hash: hash && hash(w) }, history: { replaceState: (_a, _b, h) => { box.location.hash = h; } }, ethereum: has ? wallet : undefined,
    setTimeout: (f, ms) => setTimeout(f, ms === 2500 ? ms : ms / 1000), Blob: class { constructor([text]) { this.text = text; } }, URL: { createObjectURL: (b) => b, revokeObjectURL() {} }, addEventListener: (n, f) => { p[n] = f; },
    document: { getElementById: $, createElement: (t) => new El(t, p), body: new El("body", p), activeElement: null }, getSelection: () => ({ selectAllChildren() {} }),
    fetch: async (url, init) => {
      if (url === "/api/v1/vault/list") return server ? server(w, code, json) : json(listAnswer(w, code));
      // My server's side (lib/vault-send.js has tests of its own). p.sender: what it says to a call, or true when it sends it.
      if (url === "/api/v1/vault/send") {
        if (init?.method !== "POST") { if (p.slow) await new Promise(() => {}); return p.sender ? json({ open: true }) : json({ open: false, why: "off" }); }
        const body = JSON.parse(init.body); p.posts.push(body); if (!p.sender) return json({ error: "off", message: "This server doesn't send for owners now. Your own wallet can send it." }, 503);
        const say = typeof p.sender === "function" ? await p.sender(body, json) : undefined; if (say) return say;
        return json({ transaction: await answer("eth_sendTransaction", [{ from: TO, ...body }]), sent: "x" });
      }
      if (url === "/vault-owner-tool.html") { if (p.noTool) throw new TypeError("Failed to fetch"); return new Response(file("vault-owner-tool.html")); }
      if (url.startsWith("/api/v1/vault/afuel")) return p.afuel ? json(...await p.afuel(url, init)) : json({ linked: false });
      const { id, method, params } = JSON.parse(init.body);
      try {
        const said = await p.hook(method, params[0], () => answer(method, params), params); // undefined: the honest answer
        return json({ jsonrpc: "2.0", id, result: said !== undefined ? said : await answer(method, params) });
      } catch (e) { if (e.silent) throw e; return json({ jsonrpc: "2.0", id, error: { code: e.code ?? -32000, message: e.message, data: e.data } }); }
    } });
  box.window = p.box = box; p.solana = (s) => { box.solana = s; }; p.location = box.location;
  BUNDLE.runInContext(box); JS.runInContext(box);
  for (let i = 0; i < 400 && /^Reading/.test(p.text("read") || "Reading"); i++) await new Promise((r) => setTimeout(r, 5));
  p.land = (call) => answer("eth_sendTransaction", [{ from: TO, to: call.to, data: call.data }]);
  p.ask = answer; p.mint = (who, n) => answer.alone(() => w.call(MockToken, w.token, "mint", [who, n]));
  p.balance = (who) => answer.alone(() => w.balance(who)); p.state = (vault) => W.readVault(answer, vault, { code });
  return p;
}
const silent = () => { throw Object.assign(new Error("no network"), { silent: true }); };
const newVault = async (p, { per = "0.02", day = "5" } = {}) => {
  await p.press("newkey"); p.key = p.saved().at(-1).text;
  await p.give("check", p.key); p.$("per").value = per; p.$("day").value = day;
  await p.press("create"); return p.$("at").value;
};

test("from no key to a vault with money, and back: every amount and address is the one that was typed", async () => {
  const p = await open();
  assert.equal(p.$("create").disabled, true);
  await p.press("newkey"); assert.equal(p.$("create").disabled, true); // made, but not shown to be saved
  await p.give("check", "{}"); assert.equal(p.$("create").disabled, true); assert.match(p.text("keyout"), /not an owner's key file/);
  await p.give("check", W.newOwner().file); assert.equal(p.$("create").disabled, true); assert.match(p.text("keyout"), /another key file/);
  const vault = await newVault(p), s = await p.state(vault), agent = JSON.parse(p.saved().at(-1).text);
  assert.deepEqual([s.rules.perPayment, s.rules.perDay, s.ownerHash, s.rules.agent, agent.vault], [usd(0.02), 5, W.openOwner(p.key).hash, privateKeyToAccount(agent.agent_key).address, vault]);
  assert.ok(p.log.findIndex((l) => l.text?.includes("agent_key")) < p.log.findIndex((l) => l.sent), "the agent's key is saved before there is a vault");
  assert.equal(p.sent()[0].chainId, "0xc4");
  assert.equal(p.$("owneracts").hidden, false); // its owner is here
  p.$("fundby").value = "3.5"; await p.press("fund"); assert.match(p.text("actout"), /^\$3\.50 added/); assert.equal(await p.balance(vault), usd(3.5));
  p.$("outto").value = TO; p.$("outby").value = "9"; await p.press("out"); // more than there is
  assert.match(p.text("actout"), /^There is \$3\.50 in this vault/); assert.equal(p.sent().length, 2);
  p.$("outby").value = "1.25"; await p.press("out");
  assert.match(p.text("actout"), /Send \$1\.25 on X Layer to 0x1{40}\?/); assert.equal(p.sent().length, 2); // asked first
  await p.press("out"); assert.match(p.text("actout"), /^\$1\.25 went to/);
  assert.deepEqual([await p.balance(TO), await p.balance(vault)], [usd(1.25), usd(2.25)]);
  const { args } = decodeFunctionData({ abi: AgentVault.abi, data: p.sent()[2].data }), left = Number(args.at(-1).deadline) - Date.now() / 1000;
  assert.ok(left > 800 && left <= 900, `the signature is good for ${left} seconds`);
});

test("the owner's tool is saved as it is served, with the address of the vault that is open in it and nothing of the key", async () => {
  const p = await open(), plain = file("vault-owner-tool.html"); await p.press("tool"); assert.deepEqual(p.saved().at(-1), { saved: "vault-owner-tool.html", text: plain }); assert.match(p.text("toolsays"), /write down your vault's address/);
  const vault = await newVault(p); await p.press("tool"); const { saved, text } = p.saved().at(-1);
  assert.equal(saved, `vault-${vault.slice(2, 10)}-owner-tool.html`); assert.equal(text.replace(` value="${vault}">`, ' value="">'), plain); assert.match(text, new RegExp(`id="at"[^>]* value="${vault}"`)); assert.ok(!text.includes(JSON.parse(p.key).seed.slice(2)));
  p.noTool = true; const n = p.saved().length; await p.press("tool"); assert.match(p.text("toolsays"), /didn't give the file/); assert.equal(p.saved().length, n);
});

test("the rules, another agent and the stop button", async () => {
  const p = await open(), vault = await newVault(p);
  p.$("per2").value = "0.10"; p.$("day2").value = "7"; await p.press("rules");
  assert.match(p.text("actout"), /new rules hold/);
  // A stolen key: a new one, stop, some money, and only then the rules again. The old key must not come back.
  const old = (await p.state(vault)).rules.agent; await p.press("newagent");
  const agent = JSON.parse(p.saved().at(-1).text), fresh = privateKeyToAccount(agent.agent_key).address;
  await p.press("stop"); p.$("fundby").value = "1"; await p.press("fund"); await p.press("open");
  assert.equal(p.$("agent2").value, fresh); p.$("day2").value = "7"; await p.press("rules");
  assert.match(p.text("actout"), new RegExp(`new rules hold.*by the agent ${fresh}`)); assert.notEqual(fresh, old);
  const s = await p.state(vault);
  assert.deepEqual([s.rules.perPayment, s.rules.perDay, s.rules.agent], [usd(0.1), 7, fresh]);
  // What is on X Layer now is what the fields follow again; a limit with three decimals can be sent as it is filled in.
  p.$("per2").value = "1,2340"; await p.press("rules"); assert.equal(p.$("per2").value, "1.2340"); p.$("day2").value = "8"; await p.press("rules");
  assert.deepEqual([(await p.state(vault)).rules.perPayment, (await p.state(vault)).rules.perDay], [usd(1.234), 8]);
  await p.press("stop"); assert.equal((await p.state(vault)).rules.perDay, 0); assert.match(p.text("facts"), /stopped/);
  // What was typed for one vault is not carried to another.
  await p.press("newagent"); p.$("day2").value = "99"; await newVault(p);
  assert.deepEqual([p.$("day2").value, p.$("agent2").value], ["5", (await p.state(p.$("at").value)).rules.agent]);
  p.$("agent2").value = W.zeroAddress; await p.press("rules"); assert.match(p.text("actout"), /not an address/);
});

test("a node that changes its story about the rules, or lies about the time, gets nothing signed", async () => {
  const p = await open(), vault = await newVault(p), n = p.sent().length, { rules } = await p.state(vault);
  const RULES = toFunctionSelector("rules()"), lie = encodeFunctionResult({ abi: AgentVault.abi, functionName: "rules", result: { ...rules, agent: BAD } });
  p.hook = (m, a) => (m === "eth_call" && a.data === RULES ? lie : undefined);
  await p.press("stop"); assert.match(p.text("actout"), /not as it was shown/); assert.match(p.text("facts"), /bad0/i);
  p.hook = () => {}; await p.press("open");
  p.hook = async (m, _a, real) => (m === "eth_getBlockByNumber" ? { ...(await real()), timestamp: `0x${Math.floor(Date.now() / 1000 + 86400).toString(16)}` } : undefined);
  await p.give("keyfile", p.key); await p.press("stop"); assert.match(p.text("actout"), /5 minutes apart/);
  assert.equal(p.sent().length, n);
});

test("a slow X Layer: the agent's key and the address are kept, and trying again makes no second vault", async () => {
  const p = await open(); let slow = true;
  p.hook = (m) => (slow && p.sent().length && (m === "eth_getTransactionReceipt" ? null : m === "eth_getCode" ? "0x" : undefined)) || (slow && p.sent().length && m === "eth_getTransactionReceipt" ? null : undefined);
  await newVault(p);
  const agent = JSON.parse(p.saved().at(-1).text);
  assert.match(p.text("createout"), /doesn't show the vault yet/); assert.match(p.text("createat"), new RegExp(agent.vault));
  slow = false; await p.press("create");
  assert.equal(p.$("at").value, agent.vault); assert.equal(p.sent().length, 1);
  assert.equal((await p.state(agent.vault)).rules.agent, privateKeyToAccount(agent.agent_key).address);
  // Also when only the reading fails after the money arrived.
  p.hook = (m) => { if (m === "eth_getBlockByNumber") silent(); };
  p.$("fundby").value = "2"; await p.press("fund");
  assert.match(p.text("actout"), /^\$2\.00 added.*could not read/); assert.equal(await p.balance(agent.vault), usd(2));
});

test("nothing is sent on another network, after a no, without a wallet's yes, or twice at once", async () => {
  const p = await open(), vault = await newVault(p), n = p.sent().length;
  p.chainId = "0x1"; await p.press("stop"); assert.match(p.text("actout"), /Switch your wallet/);
  p.chainId = "0xc4"; p.refuse = true; await p.press("stop"); assert.match(p.text("actout"), /You said no.*signed with your key file already/);
  assert.equal(p.sent().length, n); p.refuse = false;
  p.$("day2").value = "9"; await Promise.all([p.press("rules"), p.press("stop"), p.press("rules")]);
  assert.equal(p.sent().length, n + 1); assert.equal((await p.state(vault)).rules.perDay, 9);
});

test("somebody else's vault, by a link: shown, and no button to put money in it", async () => {
  const p = await open({ hash: (w) => `#${w.vault}` }), demo = p.w.vault;
  assert.match(p.text("whose"), /demo vault.*Don't add any/); assert.deepEqual([p.$("mine").hidden, p.$("owneracts").hidden], [false, true]);
  const mine = await newVault(p), key = p.key; assert.equal(p.$("whose").hidden, true);
  p.$("at").value = demo; await p.press("open"); assert.equal(p.$("owneracts").hidden, true);
  await p.give("keyfile", key); assert.match(p.text("keysays"), /not of this vault's owner/); assert.equal(p.$("owneracts").hidden, true);
  p.$("at").value = TO; await p.press("open"); assert.match(p.text("openout"), /no vault of this kind/); assert.equal(p.$("mine").hidden, true);
  // Another link in the same tab.
  p.location.hash = `#${mine}`; await p.hashchange(); assert.match(p.text("facts"), new RegExp(mine)); assert.match(p.text("whose"), /send nothing to it/);
});

test("when the server can't read X Layer an owner still gets to the vault; before deployment the page says so", async () => {
  const p = await open({ server: (w, code, json) => json({ error: "chain_unreachable", message: "X Layer gave no answer", contracts: { list: w.list, factory: w.factory, vault_code: code } }, 503) });
  assert.match(p.text("read"), /Your vault can/); assert.equal(p.$("rob").hidden, true);
  const vault = await newVault(p); await p.press("stop"); assert.equal((await p.state(vault)).rules.perDay, 0);
  const q = await open({ server: (_w, _c, json) => json({ error: "not_deployed" }, 503) });
  assert.match(q.text("read"), /not on X Layer yet/); await q.press("newkey"); await q.give("check", q.saved()[0].text); assert.equal(q.$("create").disabled, true);
});

test("the demo: seven robberies refused, one honest payment; when its payments are used up the page says that and nothing else", async () => {
  const p = await open(), tries = () => p.$("tries").kids.map((li) => [li.kids[0].textContent, li.kids[1], li.kids[2]]);
  assert.equal(tries().length, 8);
  for (const [label, b, out] of tries()) { await b.onclick(); assert.match(out.textContent, /^Pay a listed seller \$/.test(label) ? /would let this through\. This is/ : /refuses it: (signature|BadSignature)\. \w+/, label); }
  for (let n = 0; n < 3; n++) assert.ok((await p.w.pay({ n, value: usd(0.01) })).ok);
  const said = []; for (const [, b, out] of tries()) { await b.onclick(); said.push(/^All its payments of today are used/.test(out.textContent)); }
  assert.deepEqual(said, [true, true, true, false, false, false, false, true]);
  // Refused by something else than the vault: then the page doesn't say that the vault did it.
  const other = await open({ hook: (m, a) => { if (m === "eth_call" && a.from) throw Object.assign(new Error("execution reverted: paused"), { code: 3 }); } }), first = other.$("tries").kids[0];
  await first.kids[1].onclick(); assert.equal(first.kids[2].textContent, "X Layer refuses it: paused. ");
  await p.press("pq"); assert.deepEqual(p.$("pqout").kids.map((li) => /^Valid/.test(li.kids[1].textContent)), [true, false, false]);
});

test("a node that was silent at the start can be asked again, and the demo is there after all", async () => {
  let silentNow = true; const p = await open({ hook: () => { if (silentNow) silent(); } });
  assert.equal(p.$("rereadrow").hidden, false); assert.equal(p.$("tries").childElementCount, 0); assert.equal(p.$("score").hidden, true);
  await p.press("reread"); assert.equal(p.$("rereadrow").hidden, false); // still silent: it can be asked once more
  silentNow = false; await p.press("reread");
  assert.equal(p.$("rereadrow").hidden, true); assert.equal(p.$("tries").childElementCount, 8); assert.match(p.text("read"), /^Read from X Layer/);
  assert.equal((await open()).$("rereadrow").hidden, true); // nothing to ask again when it answered at once
  // A vault that was opened by a link comes along.
  silentNow = true; const q = await open({ hook: () => { if (silentNow) silent(); }, hash: (w) => `#${w.vault}` }); assert.equal(q.$("mine").hidden, true);
  silentNow = false; await q.press("reread"); assert.equal(q.$("mine").hidden, false); assert.equal(q.$("tries").childElementCount, 8);
  // And so does a server that gave no answer: the robberies were away, and come back.
  let down = true; const r = await open({ server: (w, code, json) => { if (down) throw new Error("no server"); return json(listAnswer(w, code)); } });
  assert.match(r.text("read"), /could not reach the server/); assert.deepEqual([r.$("rereadrow").hidden, r.$("rob").hidden], [false, true]);
  down = false; await r.press("reread"); assert.deepEqual([r.$("rereadrow").hidden, r.$("rob").hidden, r.$("tries").childElementCount], [true, false, 8]);
});

test("without a wallet in the browser no vault is promised: no address, and no key for an agent", async () => {
  const p = await open({ wallet: false });
  await newVault(p); assert.match(p.text("createout"), /no wallet in this browser/); assert.equal(p.text("createat"), "");
  assert.equal(p.saved().length, 1); // the owner's key alone
  const q = await open(); await newVault(q); assert.match(q.text("createat"), new RegExp(`second file, ${q.saved().at(-1).saved}: the one for your agent`));
});

test("the demo says it pays nobody when its list is too old, and takes no AFUEL wallet: its agent's key is everybody's", async () => {
  // Tests of yesterday are young enough, those of the day before are not: the list's age counts from the start of the day of its tests.
  for (const [days, sellers] of [[1, /^[1-9]/], [2, /^0$/]]) {
    let max; const p = await open({ server: (w, code, json) => { max = w.rules.maxListAge; const l = listAnswer(w, code); l.on_chain.tested = new Date((w.now - days * V.DAY) * 1000).toISOString().slice(0, 10); return json(l); } });
    assert.equal(max, 2 * V.DAY); assert.match(p.text("sellers"), sellers); assert.equal(/too old for its rules: it pays nobody/.test(p.text("read")), days === 2);
  }
  const p = await open(), posts = []; p.afuel = (_u, init) => { if (init) posts.push(init); return [{ linked: false }]; };
  p.solana({ publicKey: "So1anaWa11et", connect: async () => assert.fail("no wallet is asked"), signMessage: async () => assert.fail("no wallet is asked") });
  p.$("at").value = p.w.vault; await p.press("open"); await p.give("keyfile", W.newOwner((n) => new Uint8Array(n).fill(1)).file); assert.equal(p.$("owneracts").hidden, false);
  await p.press("link"); assert.match(p.text("actout"), /^Not this vault: the key of its agent is public/); assert.equal(posts.length, 0);
});

test("a transaction X Layer would refuse is not sent, one it refused did not happen, and one it never confirmed is not called done", async () => {
  const p = await open(), vault = await newVault(p), n = p.sent().length, BALANCE = toFunctionSelector("balanceOf(address)");
  // The page thinks there is money; X Layer's simulation says no.
  p.hook = (m, a) => (m === "eth_call" && a.data.startsWith(BALANCE) ? `0x${usd(5).toString(16).padStart(64, "0")}` : undefined);
  await p.press("open"); await p.give("keyfile", p.key); p.$("outto").value = TO; p.$("outby").value = "2"; await p.press("out"); await p.press("out");
  assert.match(p.text("actout"), /would refuse this.*Nothing was sent.*signed with your key file already/); assert.equal(p.sent().length, n);
  p.hook = (m) => (m === "eth_getTransactionReceipt" ? { status: "0x0" } : undefined);
  p.$("fundby").value = "1"; await p.press("fund"); assert.match(p.text("actout"), /^X Layer refused it/); assert.equal(p.$("actout").className, "no");
  p.hook = (m) => (m === "eth_getTransactionReceipt" ? null : undefined);
  await p.press("fund"); assert.match(p.text("actout"), /not confirmed it yet, and it can still happen/); assert.equal(p.$("actout").className, "no");
});

test("a withdrawal is asked again when the address or the amount changed", async () => {
  const p = await open(), vault = await newVault(p); p.$("fundby").value = "5"; await p.press("fund"); const n = p.sent().length;
  p.$("outto").value = TO; p.$("outby").value = "1"; await p.press("out"); p.$("outto").value = HOME; await p.press("out"); p.$("outby").value = "2"; await p.press("out");
  assert.match(p.text("actout"), new RegExp(`Send \\$2\\.00 on X Layer to ${HOME}\\?`, "i")); assert.equal(p.sent().length, n); assert.equal(await p.balance(vault), usd(5));
});

test("trying again with other rules makes the vault with those rules; a node with another story about them is not believed", async () => {
  const p = await open(); p.refuse = true; await newVault(p); const first = p.text("createat");
  p.refuse = false; p.$("day").value = "9"; await p.press("create");
  assert.notEqual(p.text("createat"), first); assert.equal((await p.state(p.$("at").value)).rules.perDay, 9);
  const q = await open(), RULES = toFunctionSelector("rules()");
  q.hook = async (m, a, real) => (m === "eth_call" && a.data === RULES && a.to !== q.w.vault ? encodeFunctionResult({ abi: AgentVault.abi, functionName: "rules", result: { ...decodeFunctionResult({ abi: AgentVault.abi, functionName: "rules", data: await real() }), agent: BAD } }) : undefined);
  await newVault(q); assert.match(q.text("createout"), /other rules than you set.*Send no money/); assert.equal(q.$("mine").hidden, true);
});

test("a vault that follows another list or pays in another token is marked", async () => {
  const p = await open(), vault = await newVault(p), { rules } = await p.state(vault), RULES = toFunctionSelector("rules()");
  assert.doesNotMatch(p.text("facts"), /not (the one|USD)/);
  p.hook = (m, a) => (m === "eth_call" && a.data === RULES ? encodeFunctionResult({ abi: AgentVault.abi, functionName: "rules", result: { ...rules, list: TO, token: BAD } }) : undefined);
  await p.press("open"); assert.match(p.text("facts"), /not the one of x402 Doctor: 0x1{40}/); assert.match(p.text("facts"), /not USD₮0: 0xbad0/i);
});

test("an AFUEL wallet is linked with both signatures, and the key file alone ends it", async () => {
  const p = await open(), vault = await newVault(p), k = W.openOwner(p.key), posts = [], bytes = new Uint8Array(64).fill(7);
  await p.press("link"); assert.match(p.text("actout"), /no Solana wallet in this browser/);
  const asked = [], sol = { connect: async () => ({ publicKey: { toString: () => "So1anaWa11et" } }), signMessage: async (b) => { asked.push(new TextDecoder().decode(b)); if (sol.refuse) throw Object.assign(new Error("x"), { code: 4001 }); return { signature: bytes }; } };
  p.solana(sol);
  let said = [{ linked: true }];
  p.afuel = (url, init) => { if (!init) return [{ linked: url.endsWith(p.other ?? "x") ? false : true, since: "2026-12-30T10:00:00.000Z", now: "2026-12-30T12:00:00.000Z" }]; posts.push(JSON.parse(init.body)); return said; };
  sol.refuse = true; await p.press("link"); assert.match(p.text("actout"), /You said no/); assert.equal(posts.length, 0);
  sol.refuse = false; await p.press("link"); assert.match(p.text("actout"), /^Linked/); assert.match(p.text("afuelsays"), /So1anaWa11et/); assert.equal(p.$("unlink").hidden, false);
  const [b] = posts, text = W.linkMessage(b);
  assert.equal(b.at, "2026-12-30T12:00:00.000Z", "the server's time, whatever this device's clock says");
  assert.deepEqual([b.vault, b.wallet, b.unlink, b.wallet_signature, asked.at(-1)], [vault, "So1anaWa11et", false, W.base58(bytes), text]);
  assert.deepEqual([b.owner_key, ml_dsa65.verify(hexToBytes(b.owner_signature), new TextEncoder().encode(`fizzl-agent-vault-afuel/1:${text}`), hexToBytes(b.owner_key))], [k.publicKey, true]);
  assert.deepEqual(Object.keys(b).sort(), ["at", "owner_key", "owner_signature", "unlink", "vault", "wallet", "wallet_signature"], "nothing of the key file goes along");
  said = [{ message: "Not now." }, 503]; await p.press("unlink"); assert.match(p.text("actout"), /^Not now/); assert.equal(p.$("unlink").hidden, false);
  said = [{ error: "Too many links" }, 429]; await p.press("unlink"); assert.match(p.text("actout"), /^Too many tries/);
  p.solana(undefined); const times = asked.length; // the wallet isn't here any more
  said = [{ linked: false }]; await p.press("unlink"); const end = posts.at(-1), words = W.linkMessage(end);
  assert.match(words, /^Fizzl: end the link[\s\S]*AFUEL wallet: the one that is linked now/);
  assert.deepEqual([asked.length, end.unlink, end.wallet, "wallet_signature" in end, p.$("unlink").hidden], [times, true, null, false, true]);
  assert.equal(ml_dsa65.verify(hexToBytes(end.owner_signature), new TextEncoder().encode(`fizzl-agent-vault-afuel/1:${words}`), hexToBytes(end.owner_key)), true);
  assert.match(p.text("afuelsays"), /^Link the Solana wallet/);
  // Opened again later: the page asks the server, and says since when.
  const q = await open({ hash: undefined }); q.afuel = p.afuel; await newVault(q); await new Promise((f) => setTimeout(f, 20));
  assert.match(q.text("afuelsays"), /since 2026-12-30/); assert.equal(q.$("unlink").hidden, false);
});

test("what the page says about a link is about the vault that is open", async () => {
  const p = await open(), a = await newVault(p), keyA = p.key, linked = new Set([a]), later = (f = () => {}) => new Promise((r) => setTimeout(r, 20)).then(f);
  let wait = null, slow = null;
  p.afuel = async (url, init) => { if (slow && slow.vault === url.split("=")[1]) await slow.till; if (init) { const b = JSON.parse(init.body); linked.add(b.vault); return [{ linked: true }]; } return [{ linked: linked.has(url.split("=")[1]), since: "2026-12-30T10:00:00.000Z", now: "2026-12-30T12:00:00.000Z" }]; };
  p.$("at").value = a; await p.press("open"); await p.give("keyfile", keyA); await later();
  assert.match(p.text("afuelsays"), /^Linked to an AFUEL wallet since/, "Look asks again");
  const b = await newVault(p); await later(); assert.notEqual(a, b);
  assert.match(p.text("afuelsays"), /^Link the Solana wallet/, "another vault, made on the same page"); assert.equal(p.$("unlink").hidden, true);
  const keyB = p.key; p.$("at").value = a; await p.press("open"); await p.give("keyfile", keyA); await later();
  assert.match(p.text("afuelsays"), /^Linked to an AFUEL wallet since/); assert.equal(p.$("unlink").hidden, false);
  p.$("at").value = b; await p.press("open"); await p.give("keyfile", keyB); await later();
  assert.match(p.text("afuelsays"), /^Link the Solana wallet/); assert.equal(p.$("unlink").hidden, true);
  // The server answers late about a vault that is no longer open.
  let go; slow = { vault: a, till: new Promise((r) => { go = r; }) };
  p.$("at").value = a; await p.press("open"); await p.give("keyfile", keyA); p.$("at").value = b; await p.press("open"); await p.give("keyfile", keyB); go(); await later(); slow = null;
  assert.match(p.text("afuelsays"), /^Link the Solana wallet/); assert.equal(p.$("unlink").hidden, true);
  // The server can't read the link: that is said, and the owner can still end it. Its time comes from the answer's header.
  const other = p.afuel; let post = null;
  p.afuel = async (url, init) => { if (init) { post = JSON.parse(init.body); return [{ linked: false }]; } return [{ error: "x", message: "X Layer can't be read now." }, 503, { date: "Wed, 30 Dec 2026 12:00:05 GMT" }]; };
  await p.press("open"); await later();
  assert.match(p.text("afuelsays"), /can't be read now: X Layer can't be read now\./); assert.equal(p.$("unlink").hidden, false);
  await p.press("unlink"); assert.deepEqual([post?.vault.toLowerCase(), post?.unlink, post?.at], [b.toLowerCase(), true, "2026-12-30T12:00:05.000Z"]); assert.match(p.text("afuelsays"), /^Link the Solana wallet/);
  // An answer from before the end doesn't bring the link back on the page.
  p.afuel = async (url, init) => { if (!init && !slow.asked) { slow.asked = true; await slow.till; return [{ linked: true, since: "2026-12-30T10:00:00.000Z", now: "2026-12-30T12:00:00.000Z" }]; } return [{ linked: false, now: "2026-12-30T12:00:00.000Z" }]; };
  slow = { till: new Promise((r) => { go = r; }) }; await p.press("open"); await p.press("unlink"); go(); await later();
  assert.match(p.text("afuelsays"), /^Link the Solana wallet/); assert.equal(p.$("unlink").hidden, true);
  p.afuel = other; slow = null;
  // Another vault is opened while the wallet still asks: what happened is told about the right one.
  p.solana({ connect: async () => ({ publicKey: { toString: () => "So1anaWa11et" } }), signMessage: async () => { await new Promise((r) => { wait = r; }); return { signature: new Uint8Array(64) }; } });
  const pressing = p.press("link"); while (!wait) await later();
  p.$("at").value = a; await p.press("open"); await p.give("keyfile", keyA); await later(); wait(); await pressing;
  assert.ok(linked.has(b)); assert.match(p.text("actout"), new RegExp(`^The vault you had open before \\(${b}\\): Linked`, "i"));
  assert.doesNotMatch(p.text("afuelsays"), /So1anaWa11et/);
  // A no in the wallet is about that vault too.
  p.solana({ connect: async () => ({ publicKey: { toString: () => "So1anaWa11et" } }), signMessage: async () => { await new Promise((r) => { wait = r; }); throw Object.assign(new Error("x"), { code: 4001 }); } });
  wait = null; const no = p.press("link"); while (!wait) await later();
  p.$("at").value = b; await p.press("open"); await p.give("keyfile", keyB); wait(); await no;
  assert.match(p.text("actout"), new RegExp(`^The vault you had open before \\(${a}\\): You said no`, "i"));
});

test("without a wallet: my server sends it all, and gets nothing of a key", async () => {
  const p = await open({ wallet: false, sender: true }); assert.deepEqual([p.$("free").hidden, p.$("ownway").hidden, p.$("ownrow").hidden], [false, true, false]);
  await p.press("pick1"); assert.deepEqual([p.$("per").value, p.$("day").value, p.$("custom").hidden, p.$("pick1").attrs["aria-pressed"], p.$("pick2").attrs["aria-pressed"]], ["0.01", "20", true, "true", "false"]);
  await p.press("newkey"); p.key = p.saved().at(-1).text; assert.match(p.saved().at(-1).saved, /^KEEP-THIS-vault-key-/);
  p.$("paste").value = p.key.replace(/\n/g, ""); p.$("paste").oninput(); assert.match(p.text("keyout"), /Good, that is your key/); // as a one-line field gives it back
  await p.press("create"); const vault = p.$("at").value, s = await p.state(vault), file = p.saved().at(-1);
  assert.deepEqual([s.rules.perPayment, s.rules.perDay, s.ownerHash], [usd(0.01), 20, W.openOwner(p.key).hash]);
  // The money and the agent: the right address, and a text that names the file and holds no key.
  assert.deepEqual([p.text("intoat"), p.$("money").hidden, p.$("hand").hidden, p.text("handfile"), file.saved], [vault, false, false, `agent-key-${vault.slice(2, 10)}.json`, `agent-key-${vault.slice(2, 10)}.json`]);
  assert.match(p.$("qr").src, /^data:image\/svg\+xml,/); assert.match(p.text("prompt"), new RegExp(`node vault-agent\\.mjs ${file.saved} "https://…" --max`)); assert.match(p.text("prompt"), /at most \$0\.01 at a time and 20 times a day/);
  assert.ok(!p.text("prompt").includes(JSON.parse(file.text).agent_key));
  // It sees the money come in.
  await p.mint(vault, usd(2)); for (let i = 0; i < 200 && !/arrived/.test(p.text("arrived")); i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(p.text("arrived"), "$2.00 arrived. Your agent can pay now."); assert.match(p.text("facts"), /\$2\.00/);
  await p.press("open"); await p.give("keyfile", p.key); assert.match(p.text("arrived"), /^\$2\.00 arrived/, "the same vault opened again");
  p.$("outto").value = TO; p.$("outby").value = "0.5"; await p.press("out"); await p.press("out"); assert.match(p.text("actout"), /^\$0\.50 went to/); assert.equal(await p.balance(TO), usd(0.5));
  await p.press("newagent"); await p.press("rules"); assert.equal(p.text("handfile"), p.saved().at(-1).saved); assert.equal((await p.state(vault)).rules.agent, privateKeyToAccount(JSON.parse(p.saved().at(-1).text).agent_key).address);
  await p.press("stop"); assert.equal((await p.state(vault)).rules.perDay, 0);
  assert.equal(p.sent().length, 0); assert.equal(p.posts.length, 4);
  const { seed } = JSON.parse(p.key); for (const b of p.posts) { assert.deepEqual(Object.keys(b), ["to", "data"]); assert.ok(!b.data.toLowerCase().includes(seed.slice(2))); }
  for (const f of p.saved().slice(1)) assert.ok(!p.posts.some((b) => b.data.toLowerCase().includes(JSON.parse(f.text).agent_key.slice(2).toLowerCase())));
});

test("another vault of the same owner: its own address, and its own money", async () => {
  const p = await open({ wallet: false, sender: true }), a = await newVault(p), keyA = p.key, b = await newVault(p); assert.equal(p.text("intoat"), b);
  p.$("at").value = a; await p.press("open"); assert.equal(p.text("intoat"), b, "not before its key is there"); await p.give("keyfile", keyA); assert.equal(p.text("intoat"), a); assert.match(p.text("arrived"), /^Waiting/);
  await p.mint(b, usd(2)); await new Promise((r) => setTimeout(r, 60)); assert.match(p.text("arrived"), /^Waiting/, "the money of the other one is not this one's");
  await p.mint(a, usd(1)); for (let i = 0; i < 200 && !/arrived/.test(p.text("arrived")); i++) await new Promise((r) => setTimeout(r, 10)); assert.match(p.text("arrived"), /^\$1\.00 arrived/);
});

test("my server says no, loses its answer or stops: nothing happens twice, and what happened is found", async () => {
  const p = await open({ sender: true }), vault = await newVault(p), n = p.posts.length;
  p.sender = (_b, json) => json({ error: "sanctioned", message: "That address is on the list." }, 403);
  p.$("day2").value = "9"; await p.press("rules"); assert.match(p.text("actout"), /^That address is on the list\. It was signed with your key file already/); assert.equal((await p.state(vault)).rules.perDay, 5);
  // Sent, and the answer got lost: the vault itself tells.
  const real = (b) => p.w.raw(b.to, b.data).then(() => { throw new Error("gone"); });
  p.sender = real; await p.press("rules"); assert.match(p.text("actout"), /^The new rules hold/); assert.equal((await p.state(vault)).rules.perDay, 9); assert.equal(p.$("day2").value, "9");
  p.sender = () => { throw new Error("gone"); }; p.$("day2").value = "8"; await p.press("rules"); assert.match(p.text("actout"), /^My server gave no clear answer\. It may have been sent/); assert.equal((await p.state(vault)).rules.perDay, 9);
  p.sender = (_b, json) => json({ error: "internal", message: "x" }, 500); await p.press("rules"); assert.match(p.text("actout"), /no clear answer/);
  p.sender = (_b, json) => json({ error: "Too many transactions; try again" }, 429); await p.press("rules"); assert.match(p.text("actout"), /^Too many at once\. Nothing was sent/);
  p.sender = (_b, json) => json({ transaction: "https://elsewhere" }); await p.press("rules"); assert.match(p.text("actout"), /no clear answer/);
  assert.equal(p.sent().length, 0); assert.ok(p.posts.length > n);
  // It stopped sending: that is said, and the next press asks the wallet.
  p.sender = (_b, json) => json({ error: "closed", message: "This server sends nothing now. Your own wallet can send it." }, 503); await p.press("rules"); assert.match(p.text("actout"), /^This server sends nothing now/);
  assert.equal(p.$("free").hidden, true); await p.press("rules"); assert.equal(p.sent().length, 1); assert.equal((await p.state(vault)).rules.perDay, 8);
  // A vault whose making got lost is found too, and not made twice.
  const q = await open({ wallet: false, sender: (b) => q.w.raw(b.to, b.data).then(() => { throw new Error("gone"); }) }); await newVault(q); assert.match(q.text("createout"), /^Your vault is there/); assert.equal(q.posts.length, 1);
});

test("whoever wants to sends it with their own wallet, and without one an agent can always be stopped", async () => {
  const p = await open({ sender: true }); p.$("own").onchange({ target: { checked: true } }); assert.match(p.text("how"), /Your wallet asks/); assert.equal(p.$("own2").checked, true);
  await newVault(p); assert.deepEqual([p.sent().length, p.posts.length], [1, 0]);
  const q = await open({ wallet: false, sender: true }), vault = await newVault(q); q.sender = (_b, json) => json({ error: "used_up", message: "All for today." }, 429); q.$("day2").value = "9"; await q.press("rules"); assert.match(q.text("actout"), /^All for today/);
  q.sender = null; await q.press("rules"); assert.match(q.text("actout"), /no wallet in this browser/); q.sender = true; await q.press("stop"); assert.equal((await q.state(vault)).rules.perDay, 0);
});

test("dollars of another kind: the page says so, and its owner takes them out", async () => {
  const p = await open({ wallet: false, sender: true }), BALANCE = toFunctionSelector("balanceOf(address)"), old = W.OTHERS[0]; let there = false;
  p.hook = (m, a) => (m === "eth_call" && a.data.startsWith(BALANCE) && a.to === old.address ? `0x${(there ? usd(3) : 0n).toString(16).padStart(64, "0")}` : undefined);
  await newVault(p); there = true; for (let i = 0; i < 200 && !/arrived/.test(p.text("arrived")); i++) await new Promise((r) => setTimeout(r, 10));
  assert.match(p.text("arrived"), /^\$3\.00 arrived, but in the older USDT\. Your agent can't pay with that/); await new Promise((r) => setTimeout(r, 30)); assert.equal(p.$("stray").hidden, false); assert.match(p.text("straysays"), /\$3\.00 in the older USDT/);
  await p.press("strayout"); assert.match(p.text("actout"), /Fill in the address/); p.$("outto").value = TO; await p.press("strayout"); assert.match(p.text("actout"), /Send \$3\.00 of the older USDT on X Layer to 0x1{40}\?/);
  const n = p.posts.length; p.sender = (b, json) => { const { functionName, args } = decodeFunctionData({ abi: AgentVault.abi, data: b.data }); assert.deepEqual([functionName, args[0], args[1], args[2]], ["withdraw", old.address, TO, usd(3)]); return json({ error: "x", message: "No." }, 400); };
  await p.press("strayout"); assert.equal(p.posts.length, n + 1); assert.match(p.text("actout"), /^No\./);
  // What was in there already is no news.
  const q = await open({ wallet: false, sender: true }); q.hook = p.hook; await newVault(q); await new Promise((r) => setTimeout(r, 80)); assert.match(q.text("arrived"), /^Waiting/); assert.equal(q.$("stray").hidden, false);
});

// ---- what the first review found

const until = async (ok) => { for (let i = 0; i < 300 && !ok(); i++) await new Promise((r) => setTimeout(r, 10)); assert.ok(ok()); };

test("a transaction that failed doesn't say that nothing happened: the vault does", async () => {
  const p = await open({ wallet: false, sender: true }), vault = await newVault(p); await p.mint(vault, usd(4)); await p.press("open"); await p.give("keyfile", p.key);
  // The first one went through and its answer got lost; this is the hash of a second one, which failed because of that.
  p.hook = (m) => (m === "eth_getTransactionReceipt" ? { status: "0x0" } : undefined);
  p.$("outto").value = TO; p.$("outby").value = "1"; await p.press("out"); await p.press("out"); assert.match(p.text("actout"), /^\$1\.00 went to/); assert.equal(await p.balance(TO), usd(1));
  // My server can't tell: the vault can.
  p.sender = async (b, json) => { await p.w.raw(b.to, b.data); return json({ error: "unclear", message: "It may have been sent." }, 503); }; p.$("day2").value = "5"; p.$("per2").value = "0.03"; await p.press("rules"); assert.match(p.text("actout"), /^The new rules hold/);
  // And one that really failed.
  p.sender = (_b, json) => json({ transaction: `0x${"ab".repeat(32)}` }); p.$("day2").value = "9"; await p.press("rules"); assert.match(p.text("actout"), /^X Layer refused it, and nothing changed\./); assert.equal((await p.state(vault)).rules.perDay, 5);
  // The same for a new vault.
  const q = await open({ wallet: false, sender: true }); q.hook = p.hook; await newVault(q); assert.match(q.text("createout"), /^Your vault is there/);
});

test("the text for the agent belongs to the vault that is open, with its rules of now", async () => {
  const p = await open({ wallet: false, sender: true }), a = await newVault(p), keyA = p.key, fileA = p.text("handfile"), b = await newVault(p); assert.notEqual(p.text("handfile"), fileA);
  p.$("at").value = a; await p.press("open"); await p.give("keyfile", keyA); assert.deepEqual([p.text("intoat"), p.text("handfile"), p.$("hand").hidden], [a, fileA, false]);
  p.$("per2").value = "0.01"; p.$("day2").value = "3"; await p.press("rules"); assert.match(p.text("prompt"), /at most \$0\.01 at a time and 3 times a day/);
  await p.press("stop"); assert.match(p.text("prompt"), /Its owner stopped it for now/);
  // A new key: a file with a name of its own, and only once the vault follows it.
  await p.press("newagent"); const fresh = p.saved().at(-1).saved; assert.notEqual(fresh, fileA); assert.equal(p.text("handfile"), fileA); p.$("day2").value = "3"; await p.press("rules"); assert.deepEqual([p.$("hand").hidden, p.text("handfile")], [false, fresh]); assert.ok(p.text("prompt").includes(fresh) && !p.text("prompt").includes(fileA));
  // An agent this page has no file of.
  p.$("agent2").value = HOME; p.$("day2").value = "4"; await p.press("rules"); assert.deepEqual([p.$("hand").hidden, p.$("ownagent").hidden], [true, false]); assert.ok(b);
});

test("money is seen too when some went out while it waited", async () => {
  const p = await open({ wallet: false, sender: true }), vault = await newVault(p); await p.mint(vault, usd(5)); await until(() => /^\$5\.00 arrived/.test(p.text("arrived")));
  const q = await open({ wallet: false, sender: true }); let balance = usd(5); const BALANCE = toFunctionSelector("balanceOf(address)"); q.hook = (m, a) => (m === "eth_call" && a.data.startsWith(BALANCE) && a.to.toLowerCase() === W.TOKEN.address.toLowerCase() ? `0x${balance.toString(16).padStart(64, "0")}` : undefined);
  await newVault(q); balance = usd(1); await new Promise((r) => setTimeout(r, 80)); assert.match(q.text("arrived"), /^Waiting/); balance = usd(4); await until(() => /^\$3\.00 arrived/.test(q.text("arrived")));
});

test("a key that was saved before makes a vault too", async () => {
  const p = await open({ wallet: false, sender: true }), file = W.newOwner().file; assert.equal(p.$("create").disabled, true);
  await p.press("havekey"); assert.deepEqual([p.$("again").hidden, p.$("havekey").hidden], [false, true]); await p.give("check", file); assert.match(p.text("keyout"), /Good, that is your key/);
  await p.press("create"); assert.equal((await p.state(p.$("at").value)).ownerHash, W.openOwner(file).hash);
});

// ---- what the second review found

test("another change that came first is not taken for this one", async () => {
  const p = await open({ wallet: false, sender: true }), vault = await newVault(p); await p.mint(vault, usd(4)); await p.press("open"); await p.give("keyfile", p.key);
  // A change that seemed lost, and lands right before the next one.
  let kept = null; const lose = (b) => { kept = b; throw new Error("gone"); }, behind = (say) => async (_b, json) => { await p.land(kept); return say(json); };
  const unclear = (json) => json({ error: "unclear", message: "It may have been sent." }, 503), failed = (json) => json({ transaction: `0x${"ab".repeat(32)}` }); p.hook = (m, a) => (m === "eth_getTransactionReceipt" && a === `0x${"ab".repeat(32)}` ? { status: "0x0" } : undefined);
  p.sender = lose; p.$("day2").value = "9"; await p.press("rules"); assert.match(p.text("actout"), /no clear answer/);
  p.sender = behind(unclear); await p.press("stop"); assert.match(p.text("actout"), /^Another change of this vault came first/); assert.equal((await p.state(vault)).rules.perDay, 9); assert.match(p.text("facts"), /9 payments/);
  for (const [day, how] of [["8", unclear], ["7", failed]]) {
    p.sender = lose; p.$("day2").value = day; await p.press("rules"); p.sender = behind(how); p.$("outto").value = TO; p.$("outby").value = "1"; await p.press("out"); await p.press("out");
    assert.match(p.text("actout"), /^Another change of this vault came first/); assert.equal(await p.balance(TO), 0n); assert.equal((await p.state(vault)).rules.perDay, Number(day));
  }
  p.sender = true; await p.press("stop"); assert.match(p.text("actout"), /^Stopped\./); assert.equal((await p.state(vault)).rules.perDay, 0);
});

test("a withdrawal that seemed lost and came late is not done again with the next press", async () => {
  const p = await open({ wallet: false, sender: true }), vault = await newVault(p); await p.mint(vault, usd(4)); await p.press("open"); await p.give("keyfile", p.key);
  let kept = null; p.sender = (b) => { kept = b; throw new Error("gone"); }; p.$("outto").value = TO; p.$("outby").value = "1"; await p.press("out"); await p.press("out"); assert.match(p.text("actout"), /no clear answer/);
  await p.land(kept); p.sender = true; const n = p.posts.length; await p.press("out"); await p.press("out"); assert.match(p.text("actout"), /^Something changed in this vault since you looked at it/); assert.equal(p.posts.length, n); assert.equal(await p.balance(TO), usd(1)); assert.match(p.text("facts"), /\$3\.00/);
  await p.press("out"); await p.press("out"); assert.match(p.text("actout"), /^\$1\.00 went to/); assert.equal(await p.balance(TO), usd(2)); // asked for again, knowing that
  // Stopping an agent doesn't wait for a second look.
  p.sender = (b) => { kept = b; throw new Error("gone"); }; await p.press("out"); await p.press("out"); await p.land(kept); p.sender = true; await p.press("stop"); assert.match(p.text("actout"), /^Stopped\./); assert.equal((await p.state(vault)).rules.perDay, 0);
});

test("no money to an address where no vault came, and my server is asked again when there is no wallet", async () => {
  const p = await open({ wallet: false, sender: (_b, json) => json({ error: "too_dear", message: "The network fee is unusually high now. Nothing was sent. Try again later." }, 503) }); await newVault(p);
  assert.match(p.text("createout"), /^The network fee is unusually high/); assert.match(p.text("createat"), /^Your vault gets this address: 0x\w{40}\. It is not there yet: send no money to it/); assert.equal(p.$("free").hidden, true);
  p.sender = true; await p.press("create"); assert.match(p.text("createout"), /^Your vault is there/); assert.match(p.text("createat"), /^Its address: /); assert.equal(p.$("free").hidden, false);
});

test("what it says about money is true for the vault as it is", async () => {
  const p = await open({ wallet: false, sender: true }), vault = await newVault(p); await p.press("stop"); await p.mint(vault, usd(2)); await until(() => /arrived/.test(p.text("arrived"))); assert.match(p.text("arrived"), /^\$2\.00 arrived\. Your agent is stopped, so it can't pay with it/);
  // Half an hour of nothing, and the money comes after it.
  const q = await open({ wallet: false, sender: true }), b = await newVault(q); await until(() => /^Nothing came in half an hour/.test(q.text("arrived"))); await q.mint(b, usd(1)); await q.press("open"); await q.give("keyfile", q.key); assert.match(q.text("arrived"), /^\$1\.00 arrived\. Your agent can pay now/);
  const s = await open({ wallet: false, sender: true }); await newVault(s); await until(() => /^Nothing came in half an hour/.test(s.text("arrived"))); await s.press("open"); await s.give("keyfile", s.key); assert.match(s.text("arrived"), /^Waiting/);
  // Other dollars, taken out again, and then the right ones.
  const BALANCE = toFunctionSelector("balanceOf(address)"); let old = 0n; const r = await open({ wallet: false, sender: true }); r.hook = (m, a) => (m === "eth_call" && a.data.startsWith(BALANCE) && a.to === W.OTHERS[0].address ? `0x${old.toString(16).padStart(64, "0")}` : undefined);
  const c = await newVault(r); old = usd(3); await until(() => /in the older USDT/.test(r.text("arrived"))); old = 0n; await until(() => /^Waiting/.test(r.text("arrived"))); await r.mint(c, usd(1)); await until(() => /^\$1\.00 arrived\. Your agent can pay now/.test(r.text("arrived")));
});

// ---- what the third review found

test("a stop goes to my server first, wallet or not, and to the wallet when that says no", async () => {
  const p = await open({ sender: true }), vault = await newVault(p); p.sender = (_b, json) => json({ error: "used_up", message: "All for today." }, 429); p.$("day2").value = "9"; await p.press("rules"); assert.equal(p.$("free").hidden, true); p.chainId = "0x1";
  p.sender = true; const n = p.posts.length; await p.press("stop"); assert.equal(p.posts.length, n + 1); assert.match(p.text("actout"), /^Stopped\./); assert.equal((await p.state(vault)).rules.perDay, 0); assert.equal(p.sent().length, 0);
  const q = await open({ sender: true }), b = await newVault(q); q.sender = (_b, json) => json({ error: "closed", message: "Closed." }, 503); await q.press("stop"); assert.equal(q.sent().length, 1); assert.equal((await q.state(b)).rules.perDay, 0);
  // With the box ticked it is the wallet's alone.
  const r = await open({ sender: true }); await newVault(r); r.$("own").onchange({ target: { checked: true } }); const m = r.posts.length; await r.press("stop"); assert.deepEqual([r.posts.length, r.sent().length], [m, 1]);
  // And it doesn't wait for a server that only has to say if it is open.
  const s = await open({ wallet: false, sender: true }); await newVault(s); s.sender = (_b, json) => json({ error: "closed", message: "Closed." }, 503); await s.press("stop"); s.sender = true; s.slow = true; await s.press("stop"); assert.match(s.text("actout"), /^Stopped\./);
});

test("a withdrawal that happened is never called another change, also when a node doesn't have its record yet", async () => {
  const p = await open({ wallet: false, sender: true }), vault = await newVault(p); await p.mint(vault, usd(4)); await p.press("open"); await p.give("keyfile", p.key);
  const unclear = async (b, json) => { await p.land(b); return json({ error: "unclear", message: "It may have been sent." }, 503); }, LOGS = (m, a) => m === "eth_getLogs" && a.address?.toLowerCase() === vault.toLowerCase(); let asked = 0;
  p.sender = unclear; p.hook = (m, a) => (LOGS(m, a) && asked++ < 2 ? [] : undefined); p.$("outto").value = TO; p.$("outby").value = "1"; await p.press("out"); await p.press("out"); assert.match(p.text("actout"), /^\$1\.00 went to/); assert.ok(asked > 2);
  p.hook = (m, a) => { if (LOGS(m, a)) throw new Error("no logs"); }; await p.press("out"); await p.press("out"); assert.match(p.text("actout"), /^The vault changed, but this page can't see if it was by this withdrawal\. Don't do it again before/); assert.equal(await p.balance(TO), usd(2)); assert.match(p.text("facts"), /\$2\.00/);
});

test("a node that is behind is waited for, and what it says isn't shown as news", async () => {
  const p = await open({ wallet: false, sender: true }), vault = await newVault(p); await p.mint(vault, usd(4)); await p.press("open"); await p.give("keyfile", p.key);
  p.$("outto").value = TO; p.$("outby").value = "1"; await p.press("out"); await p.press("out"); assert.match(p.text("facts"), /\$3\.00/);
  const NONCE = toFunctionSelector("ownerNonce()"); let old = Infinity; p.hook = (m, a) => (m === "eth_call" && a.data === NONCE && old-- > 0 ? `0x${"0".repeat(64)}` : undefined);
  const n = p.posts.length; await p.press("out"); await p.press("out"); assert.match(p.text("actout"), /^X Layer's node is behind/); assert.match(p.text("facts"), /\$3\.00/); assert.equal(p.posts.length, n);
  old = 2; await p.press("out"); await p.press("out"); assert.match(p.text("actout"), /^\$1\.00 went to/); assert.equal(await p.balance(TO), usd(2));
});

test("the sentence about money follows the rules, and a read that failed is no news", async () => {
  const p = await open({ wallet: false, sender: true }), vault = await newVault(p); await p.mint(vault, usd(2)); await until(() => /^\$2\.00 arrived\. Your agent can pay now/.test(p.text("arrived"))); await p.press("stop"); assert.match(p.text("arrived"), /^\$2\.00 arrived\. Your agent is stopped/);
  p.$("day2").value = "4"; await p.press("rules"); assert.match(p.text("arrived"), /^\$2\.00 arrived\. Your agent can pay now/);
  const BALANCE = toFunctionSelector("balanceOf(address)"), old = (q, say) => { q.hook = (m, a) => (m === "eth_call" && a.data.startsWith(BALANCE) && a.to === W.OTHERS[0].address ? say() : undefined); }, three = `0x${usd(3).toString(16).padStart(64, "0")}`;
  const q = await open({ wallet: false, sender: true }); let n = 0; old(q, () => { if (n++ % 3 === 1) throw new Error("busy"); return three; }); await newVault(q); await until(() => n > 12); assert.match(q.text("arrived"), /^Waiting/);
  // Other dollars came, and after half an hour it says that it stopped looking.
  const r = await open({ wallet: false, sender: true }); let there = false; old(r, () => (there ? three : `0x${"0".repeat(64)}`)); await newVault(r); there = true; await until(() => /in the older USDT.*stopped looking now/.test(r.text("arrived")));
});

test("the wallet gets a fee that X Layer really asks, and decides itself when the node says something odd or nothing", async () => {
  const fees = async (said) => {
    const p = await open({ hook: (m) => { if (m === "eth_gasPrice") return typeof said === "function" ? said() : said; } });
    await newVault(p); assert.match(p.text("createout"), /Your vault is there/, String(said)); assert.equal(p.sent().length, 1);
    const { from, to, data, chainId, ...fee } = p.sent()[0]; return { ...fee };
  };
  assert.deepEqual(await fees("0x1312d01"), { maxFeePerGas: "0x3938703", maxPriorityFeePerGas: "0x989680" }); // 0.020000001 gwei, as X Layer said on 1 January 2027
  assert.deepEqual(await fees("0x5f5e100"), { maxFeePerGas: "0x11e1a300", maxPriorityFeePerGas: "0x2faf080" }); // 0.1 gwei, the highest
  for (const low of ["0x0", "0x1", "0x1312cff"]) assert.deepEqual(await fees(low), { maxFeePerGas: "0x3938700", maxPriorityFeePerGas: "0x989680" }, low); // below what X Layer takes
  for (const odd of ["0x5f5e101", "0xffffffffffffffffffff", "0x", "20000000", 20_000_000, null, {}, () => { throw new Error("busy"); }]) assert.deepEqual(await fees(odd), {}, String(odd));
  const began = Date.now(); assert.deepEqual(await fees(() => new Promise(() => {})), {}); assert.ok(Date.now() - began < 8000, "a node that is silent holds nothing up");
});

test("a wallet that doesn't take a fee from a page is asked once more without it, and a no is a no", async () => {
  const p = await open(), vault = await newVault(p), asked = [];
  p.before = (tx) => { asked.push("maxFeePerGas" in tx); if (tx.maxFeePerGas) throw Object.assign(new Error("Invalid params"), { code: -32602 }); };
  const n = p.sent().length; await p.press("stop"); assert.deepEqual(asked, [true, false]); assert.equal(p.sent().length, n + 1);
  assert.equal(p.sent().at(-1).maxFeePerGas, undefined); assert.equal((await p.state(vault)).rules.perDay, 0);
  for (const code of [4001, -32000, -32603, -32602]) {
    const q = await open(); await newVault(q); const tries = [], had = q.sent().length;
    q.before = () => { tries.push(1); throw Object.assign(new Error("no"), { code }); };
    await q.press("stop"); assert.equal(tries.length, code === -32602 ? 2 : 1, String(code)); assert.equal(q.sent().length, had);
  }
});

// ---- a badge in the wallet of the browser

const badge = (p, vault = p.$("at").value) => W.readBadge(p.ask, p.w.badge, vault);
test("a badge: both sign, my server sends it, the page shows it to everybody, and the owner takes it back", async () => {
  const p = await open({ sender: true }), vault = await newVault(p);
  assert.equal(p.$("badges").hidden || p.$("badgepart").hidden, false);
  await until(() => /can't be sold or sent on/.test(p.text("badgesays"))); assert.equal(p.$("unbadge").hidden, true);
  await p.press("badge"); assert.match(p.text("badgeout"), new RegExp(`^The badge is in the wallet ${HOME}`));
  assert.deepEqual([(await badge(p)).holder, (await badge(p)).current, p.sent().length], [HOME, true, 0]); // the wallet sent nothing
  assert.deepEqual(Object.keys(p.posts.at(-1)).sort(), ["data", "to"]); assert.ok(!JSON.stringify(p.posts).includes(JSON.parse(p.key).seed.slice(2)));
  await until(() => p.text("badgesays").includes(HOME)); assert.match(p.text("facts"), new RegExp(`badge${HOME} has it since \\d{4}-`));
  await p.press("badge"); assert.match(p.text("badgeout"), /has this badge already/);
  const q = p.posts.length; await p.press("unbadge"); assert.match(p.text("badgeout"), /^The badge is gone/); assert.equal(p.posts.length, q + 1);
  assert.equal((await badge(p, vault)).holder, null); await until(() => p.$("unbadge").hidden); assert.doesNotMatch(p.text("facts"), /badge/);
});

test("a badge: a no in the wallet, another network, a refusal and no wallet at all send nothing", async () => {
  const p = await open({ sender: true }); await newVault(p); const n = p.posts.length;
  p.sign = () => { throw Object.assign(new Error("no"), { code: 4001 }); }; await p.press("badge"); assert.match(p.text("badgeout"), /You said no in your wallet\. Nothing was sent/);
  p.sign = null; p.chainId = "0x1"; await p.press("badge"); assert.match(p.text("badgeout"), /Switch your wallet to X Layer first/);
  assert.equal(p.posts.length, n); p.chainId = "0xc4";
  p.sign = () => `0x${"12".repeat(65)}`; p.sender = (_b, json) => json({ error: "refused", message: "X Layer would refuse this: the signature is not the one of that wallet. Nothing was sent." }, 409);
  await p.press("badge"); assert.match(p.text("badgeout"), /not the one of that wallet/); assert.equal((await badge(p)).holder, null);
  const q = await open({ sender: true, wallet: false }); await newVault(q); const m = q.posts.length; await q.press("badge"); assert.match(q.text("badgeout"), /no wallet in this browser/); assert.equal(q.posts.length, m);
});

test("a badge whose answer got lost is found on X Layer, and one that never came isn't called there", async () => {
  const p = await open({ sender: true }); await newVault(p);
  p.sender = async (b) => { await p.land(b); throw new Error("the line broke"); };
  await p.press("badge"); assert.match(p.text("badgeout"), /^The badge is in the wallet/);
  p.sender = () => { throw new Error("the line broke"); };
  await p.press("unbadge"); assert.match(p.text("badgeout"), /may have been sent/); assert.equal((await badge(p)).holder, HOME);
});

test("a badge is for the vault that was open when the button was pressed", async () => {
  const p = await open({ sender: true }), first = await newVault(p), key = p.key, second = await newVault(p);
  p.$("at").value = first; await p.press("open"); await p.give("keyfile", key);
  p.sign = async (real) => { p.$("at").value = second; await p.press("open"); return real(); };
  await p.press("badge"); assert.deepEqual([(await badge(p, first)).holder, (await badge(p, second)).holder], [HOME, null]);
  assert.match(p.text("badgeout"), new RegExp(`The vault you had open before \\(${first}\\)`));
});

test("before there is a badge contract the page says nothing about it; a badge for an older key is called that", async () => {
  const without = (w, code, json) => { const { vault_badge, ...d } = listAnswer(w, code); return json(d); };
  const p = await open({ server: without, sender: true }); await newVault(p); assert.deepEqual([p.$("badges").hidden, p.$("badgepart").hidden], [true, true]); assert.match(HTML, /id="badges" hidden/);
  const q = await open({ sender: true }), vault = await newVault(q); await q.press("badge");
  const s = await q.state(vault), next = W.newOwner(), old = W.openOwner(q.key), hash = next.key.hash, at = { chainId: 196, vault, nonce: s.ownerNonce, deadline: s.now + 600, action: V.actions.changeOwner(hash) };
  await q.land({ to: vault, data: V.call(AgentVault.abi, "changeOwner", [next.key.publicKey, next.key.sign(V.ownerMessage(at)), V.approve(old, at)]) });
  await q.press("open"); await until(() => /older key/.test(q.text("facts")));
  await q.give("keyfile", next.file); await until(() => /names the key of now/.test(q.text("badgesays")));
  await q.press("badge"); assert.match(q.text("badgeout"), /^The badge is in the wallet/); assert.equal((await badge(q)).current, true);
});


test("a badge's wallet can take its time: the agent can be stopped meanwhile, and a second badge waits", async () => {
  const p = await open({ sender: true }), vault = await newVault(p); let answer; const asked = new Promise((r) => { p.sign = (real) => { r(); return new Promise((go) => { answer = () => go(real()); }); }; });
  const first = p.press("badge"); await asked; await p.press("unbadge"); assert.match(p.text("badgeout"), /asks you to sign/);
  await p.press("stop"); assert.equal((await p.state(vault)).rules.perDay, 0); assert.match(p.text("actout"), /stopped/i);
  answer(); await first; assert.match(p.text("badgeout"), /^The badge is in the wallet/); assert.match(p.text("actout"), /stopped/i);
});

test("when today's badges are gone the wallet sends the badge, and my server goes on with the rest", async () => {
  const p = await open({ sender: true }); await newVault(p); assert.match(p.text("badgefree"), /^It is free/);
  p.sender = (b, json) => (b.to.toLowerCase() === p.w.badge.toLowerCase() ? json({ error: "badges_used_up", message: "gone" }, 429) : undefined);
  await p.press("badge"); assert.equal((await badge(p)).holder, HOME); const n = p.sent().length, m = p.posts.length; assert.equal(n, 1);
  p.$("day2").value = "4"; await p.press("rules"); assert.deepEqual([p.sent().length, p.posts.length], [n, m + 1]);
});

test("without my server the page says who pays for a badge, and why X Layer would refuse one", async () => {
  const p = await open(); await newVault(p); assert.match(p.text("badgefree"), /^Your own wallet .* pays the network fee/);
  p.sign = () => `0x${"12".repeat(65)}`; await p.press("badge"); assert.match(p.text("badgeout"), /would refuse this: BadWalletSignature/);
});

test("another vault doesn't show the badge of the one before, not even for a moment, and one badge is told once", async () => {
  const p = await open({ sender: true }), first = await newVault(p), key = p.key; await p.press("badge"); await until(() => !p.$("unbadge").hidden);
  const BADGE_OF = toFunctionSelector("badgeOf(address)"); let go; const held = new Promise((r) => { go = r; });
  p.hook = async (m, a, real) => { if (m !== "eth_call" || !a.data.startsWith(BADGE_OF)) return undefined; const said = await real(); await held; return said; };
  const second = await newVault(p); assert.deepEqual([p.text("badgesays"), p.$("unbadge").hidden], ["", true]);
  p.$("at").value = first; await p.press("open"); await p.give("keyfile", key); go(); await until(() => p.text("facts").includes("has it since")); await new Promise((r) => setTimeout(r, 50));
  assert.equal(p.text("facts").split("has it since").length, 2); assert.notEqual(first, second);
});

// ---- a vault that the factory didn't make

const trapFor = async (p, vault) => { const s = await p.state(vault); return p.ask.alone(async () => { const trap = await p.w.deploy(Trap, [p.code, s.ownerHash, s.rules, thief.address]); p.ask.made(trap); return trap; }); };
test("a vault that somebody made without the factory, for your key: no word about adding money, no badge, and a way out for what is in it", async () => {
  const p = await open({ sender: true }), real = await newVault(p), trap = await trapFor(p, real); await p.mint(trap, usd(5));
  p.$("at").value = trap; await p.press("open"); await until(() => !/^Checking/.test(p.text("whose")));
  const warned = () => { assert.match(p.text("whose"), /^Send nothing to this vault, also when your key file opens it/); assert.equal(p.$("whose").className, "no"); assert.deepEqual([p.$("whose").hidden, p.$("addmoney").hidden], [false, true]); };
  warned(); await p.give("keyfile", p.key); warned(); assert.equal(p.text("intoat"), real, "its address is not shown as the place for money");
  p.$("fundby").value = "1"; await p.press("fund"); assert.match(p.text("actout"), /Send nothing to it/); assert.equal(p.sent().length, 0);
  const n = p.posts.length; await p.press("badge"); assert.match(p.text("badgeout"), /didn't make this vault.*Nothing was signed/); assert.equal(p.posts.length, n);
  p.solana = () => assert.fail("no wallet is asked"); await p.press("link"); assert.match(p.text("actout"), /Nothing was linked/);
  p.$("outto").value = TO; p.$("outby").value = "5"; await p.press("out"); await p.press("out"); assert.equal(await p.balance(TO), usd(5)); warned();
  p.$("at").value = real; await p.press("open"); await until(() => /^Whoever adds money/.test(p.text("whose"))); await p.give("keyfile", p.key); assert.deepEqual([p.$("whose").hidden, p.$("addmoney").hidden], [true, false]);
});

test("as long as it isn't known who made a vault the page doesn't ask for money, and the next look asks again", async () => {
  const p = await open({ sender: true }), vault = await newVault(p), key = p.key, q = await open({ sender: true, hook: (m) => { if (m === "eth_getLogs") throw new Error("busy"); } });
  const other = await newVault(q); assert.equal(q.$("addmoney").hidden, false, "one that this page made itself needs no question"); assert.ok(vault && key && other);
  q.$("at").value = q.w.vault; await q.press("open"); assert.equal(q.$("addmoney").hidden, true); q.hook = () => {};
  const made = V.ownerKey(new Uint8Array(32).fill(9)), rules = W.rulesOf({ agent: HOME, list: q.w.list, perPayment: 10n, perDay: 2 }), tx = W.createCall({ factory: q.w.factory, code: q.code, owner: made, rules, salt: `0x${"5".repeat(64)}` });
  await q.land(tx); q.hook = (m) => { if (m === "eth_getLogs") throw new Error("busy"); };
  q.$("at").value = tx.vault; await q.press("open"); await until(() => /could not check who made/.test(q.text("whose"))); assert.equal(q.$("addmoney").hidden, true);
  let n = 0; q.hook = (m) => (m === "eth_getCode" && n++ === 1 ? "0x" : undefined); // one node has the vault, the next doesn't have it yet
  await q.press("open"); await until(() => n > 1 && /could not check who made/.test(q.text("whose"))); await new Promise((r) => setTimeout(r, 20));
  q.hook = (m) => (m === "eth_getLogs" ? [] : undefined); // and a node that has the vault, but not its events yet, says nothing against it
  await q.press("open"); await until(() => /could not check who made/.test(q.text("whose")));
  q.hook = async (m, a, real) => (m === "eth_getLogs" && !a.address ? (await real()).filter((l) => l.address !== q.w.factory.toLowerCase()) : undefined); // a wrong no doesn't stay either
  await q.press("open"); await until(() => /^Send nothing to this vault/.test(q.text("whose")));
  q.hook = () => {}; await q.press("open"); await until(() => /^Whoever adds money/.test(q.text("whose")));
});

test("a stop while the page is still counting today's payments after a badge stays on the page", async () => {
  const p = await open({ sender: true }), vault = await newVault(p); let hold = false, go, seen; const counting = new Promise((r) => { seen = r; }), free = new Promise((r) => { go = r; });
  await p.press("open"); await p.give("keyfile", p.key);
  p.hook = async (m, a, real) => { if (!hold || m !== "eth_call" || !a.data.startsWith(toFunctionSelector("authorizationState(address,bytes32)"))) return undefined; const said = await real(); seen(); await free; return said; };
  assert.ok(vault);
  hold = true; const first = p.press("badge"); await counting; hold = false; await p.press("stop"); assert.match(p.text("facts"), /stopped: nobody can pay/);
  go(); await first; assert.match(p.text("facts"), /stopped: nobody can pay/);
});

test("a badge that is there later than a stop doesn't show the agent as running again, also when a node is behind", async () => {
  const p = await open({ sender: true }), vault = await newVault(p), old = new Map(); let behind = false; const READS = ["rules()", "ownerNonce()"].map((f) => toFunctionSelector(f));
  p.hook = async (m, a, real) => { if (m !== "eth_call" || !READS.includes(a.data)) return undefined; if (behind) return old.get(a.data); const said = await real(); if (!old.has(a.data)) old.set(a.data, said); return said; };
  await p.press("open"); await p.give("keyfile", p.key);
  let answer; const asked = new Promise((r) => { p.sign = (real) => { r(); return new Promise((go) => { answer = () => go(real()); }); }; });
  const first = p.press("badge"); await asked; await p.press("stop"); assert.match(p.text("facts"), /stopped: nobody can pay/);
  behind = true; answer(); await first; assert.match(p.text("badgeout"), /^The badge is in the wallet/); assert.match(p.text("facts"), /stopped: nobody can pay/); await until(() => /has it since/.test(p.text("facts"))); assert.ok(vault);
});

// ---- what happened in a vault (history.mjs has tests of its own)
const paysFrom = async (p, n, value) => { const s = await p.state(p.w.vault); await p.land((await W.payment(s, demoAgent, { to: SHOP, value, n, proof: p.w.sellers.proof(SHOP) })).call); };
const lines = (p) => p.$("pastlist").kids.map((li) => li.textContent);

test("anybody can see what an agent bought and what its owner did, with the shop's name and the sum", async () => {
  const p = await open({ hash: (w) => `#${w.vault}` }), { vault } = p.w;
  await paysFrom(p, 0, usd(0.01)); await paysFrom(p, 1, usd(0.003));
  await p.land(W.withdrawCall(await p.state(vault), demoOwner, { to: HOME, amount: usd(2) }));
  const s = await p.state(vault); await p.land(W.setRulesCall(s, demoOwner, { ...s.rules, perPayment: 0n, perDay: 0 }));
  assert.equal(p.$("pastpart").hidden, true); assert.equal(p.$("example").hidden, false);
  await p.press("past");
  const said = lines(p); assert.equal(said.length, 5);
  assert.match(said[0], /owner, ML-DSA-65The agent was stopped\./); assert.match(said[1], /ML-DSA-65The owner took out \$2\.00, to 0x/);
  assert.match(said[2], /agent, ECDSAThe agent paid \$0\.003 to shop\.example/); assert.match(said[3], /agent, ECDSAThe agent paid \$0\.01 to shop\.example/);
  assert.match(said[4], /^\d+ \w+ 20\d\d.* UTCowner, ML-DSA-65The vault was made: at most \$0\.01 a payment, 3 a day\./);
  assert.match(p.text("pastsays"), /^\$10\.00 came in, \$2\.013 went out, and \$7\.987 is there\. This page looked it up on X Layer itself, at \d+ \w+ 20\d\d, \d\d:\d\d UTC\. The names of shops/);
  assert.deepEqual([p.$("pastpart").hidden, p.$("pastmore").hidden, p.text("past")], [false, true, "Look it up again"]);
  assert.match(p.text("facts"), /stopped: nobody can pay/); // the vault was read again: what it says now agrees
  assert.equal(p.posts.length + p.sent().length, 0);
});

test("the past on the page belongs to the vault that is open, and goes when its owner changes something", async () => {
  const p = await open(), vault = await newVault(p);
  await p.press("past"); assert.equal(lines(p).length, 1); assert.match(p.text("pastsays"), /^Its agent paid nothing yet\. \$0\.00 came in, \$0\.00 went out.* UTC\.$/);
  p.$("per2").value = "0.03"; await p.press("rules"); assert.match(p.text("actout"), /^The new rules hold from now on/);
  assert.equal(p.$("pastpart").hidden, true); assert.equal(lines(p).length, 0); assert.equal(p.text("past"), "Show what happened in this vault");
  await p.press("past"); assert.equal(lines(p).length, 2); assert.match(lines(p)[0], /New rules: at most \$0\.03 a payment/);
  p.$("at").value = p.w.vault; await p.press("open"); assert.equal(lines(p).length, 0); assert.equal(p.$("pastpart").hidden, true);
  // Another vault was opened while the page was still looking: nothing of the first one is shown there.
  let go; const wait = new Promise((r) => { go = r; }); p.hook = async (m, a) => { if (m === "eth_getLogs") await wait; };
  const slow = p.press("past");
  p.$("at").value = vault; const opened = p.press("open"); await new Promise((r) => setTimeout(r, 20)); go(); await Promise.all([slow, opened]);
  assert.match(p.text("facts"), new RegExp(vault)); assert.equal(p.text("pastsays"), "");
  assert.equal(lines(p).length, 0); assert.equal(p.$("pastpart").hidden, true);
});

test("a past that X Layer doesn't give is called that, and the vault stays as it was", async () => {
  const p = await open({ hash: (w) => `#${w.vault}` }); await paysFrom(p, 0, usd(0.01));
  p.hook = (m, a) => (m === "eth_getLogs" ? [] : undefined); await p.press("past");
  assert.match(p.text("pastsays"), /doesn't have all of this vault's past/); assert.equal(p.$("pastpart").hidden, true); assert.equal(p.$("mine").hidden, false);
  p.hook = () => {}; await p.press("past"); assert.equal(lines(p).length, 2);
});

// The page's questions for events wait until go(): the ones about the owner's steps, or (money) the ones about the payments. `what`: then another answer than the real one.
const held = (p, what, money = false) => { let go, seen; const free = new Promise((r) => { go = r; }), asked = new Promise((r) => { seen = r; }); p.hook = async (m, a) => { if (m !== "eth_getLogs" || Boolean(a.topics) !== money) return undefined; seen(); await free; return what?.(); }; return { go, asked }; };

test("an agent that is stopped while the page looks up the past stays stopped, and the button is there again", async () => {
  const p = await open({ sender: true }), vault = await newVault(p); await p.press("open"); await p.give("keyfile", p.key);
  const { go, asked } = held(p), slow = p.press("past"); await asked;
  await p.press("stop"); assert.match(p.text("facts"), /stopped: nobody can pay/); assert.match(p.text("pastsays"), /^Something changed in this vault while this page was looking/);
  assert.equal(p.$("past").getAttribute("aria-disabled"), "false");
  go(); await slow; assert.match(p.text("facts"), /stopped: nobody can pay/); assert.equal(lines(p).length, 0); assert.equal(p.$("pastpart").hidden, true);
  await p.press("past"); assert.match(lines(p)[0], /The agent was stopped\./); assert.ok(vault);
});

test("a change that came from somewhere else is shown when the past is, and a node that is behind is not believed", async () => {
  const p = await open({ hash: (w) => `#${w.vault}` }), { vault } = p.w, s = await p.state(vault), NONCE = toFunctionSelector("ownerNonce()");
  await p.land(W.setRulesCall(s, demoOwner, { ...s.rules, agent: TO, perDay: 2 }));
  await p.press("past"); assert.match(lines(p)[0], /New rules: at most \$0\.01 a payment, 2 a day\. With a new agent\./); assert.match(p.text("facts"), /2 payments/); assert.equal(lines(p).length, 2);
  p.hook = (m, a) => (m === "eth_call" && a.data === NONCE ? `0x${"0".repeat(64)}` : undefined);
  await p.press("past"); assert.match(p.text("pastsays"), /doesn't show this vault as it is now/); assert.equal(p.$("pastpart").hidden, true); assert.match(p.text("facts"), /2 payments/);
});

test("another vault that is opened while the page shows what the lookup found stays open", async () => {
  const p = await open({ hash: (w) => `#${w.vault}` }), demo = p.w.vault, vault = await newVault(p), USED = toFunctionSelector("authorizationState(address,bytes32)");
  p.$("at").value = demo; await p.press("open"); const s = await p.state(demo); await p.land(W.setRulesCall(s, demoOwner, { ...s.rules, perDay: 2 }));
  let go, seen; const free = new Promise((r) => { go = r; }), asked = new Promise((r) => { seen = r; });
  p.hook = async (m, a) => { if (m === "eth_call" && a.data.startsWith(USED)) { seen(); await free; } }; const slow = p.press("past"); await asked;
  p.hook = () => {}; p.$("at").value = vault; await p.press("open"); go(); await slow;
  assert.match(p.text("facts"), new RegExp(vault)); assert.equal(lines(p).length, 0);
});

test("a fault in looking up one vault is not told under another one, which can be looked up at once", async () => {
  const p = await open({ hash: (w) => `#${w.vault}` }), demo = p.w.vault, vault = await newVault(p);
  p.$("at").value = demo; await p.press("open"); const { go, asked } = held(p, () => []), slow = p.press("past"); await asked;
  p.hook = () => {}; p.$("at").value = vault; await p.press("open"); await p.press("past"); assert.equal(lines(p).length, 1); const said = p.text("pastsays");
  go(); await slow; assert.equal(p.text("pastsays"), said); assert.equal(lines(p).length, 1); assert.match(p.text("facts"), new RegExp(vault));
});

test("another vault, or a stop, in the middle of either half of a lookup: nothing of it reaches the page", async () => {
  for (const money of [false, true]) {
    const p = await open({ hash: (w) => `#${w.vault}`, sender: true }), demo = p.w.vault, vault = await newVault(p), key = p.key; await paysFrom(p, 0, usd(0.01));
    p.$("at").value = demo; await p.press("open"); const one = held(p, null, money), slow = p.press("past"); await one.asked;
    p.hook = () => {}; p.$("at").value = vault; await p.press("open"); one.go(); await slow;
    assert.equal(p.text("pastsays"), ""); assert.equal(lines(p).length, 0); assert.match(p.text("facts"), new RegExp(vault));
    // And its own vault, stopped meanwhile.
    await p.give("keyfile", key); await p.mint(vault, usd(1)); const s = await p.state(vault), by = privateKeyToAccount(JSON.parse(p.saved().at(-1).text).agent_key);
    await p.land((await W.payment(s, by, { to: SHOP, value: usd(0.01), n: 0, proof: p.w.sellers.proof(SHOP) })).call);
    const two = held(p, null, money), slow2 = p.press("past"); await two.asked; p.hook = () => {};
    await p.press("stop"); two.go(); await slow2;
    assert.match(p.text("facts"), /stopped: nobody can pay/); assert.match(p.text("pastsays"), /^Something changed/); assert.equal(p.$("pastpart").hidden, true);
  }
});

test("money that came or went after the lookup: the past from before it doesn't stay on the page", async () => {
  const p = await open({ sender: true }), vault = await newVault(p); await p.press("past"); assert.equal(lines(p).length, 1);
  p.$("fundby").value = "5"; await p.press("fund"); assert.match(p.text("facts"), /\$5\.00/); assert.equal(lines(p).length, 0); assert.equal(p.text("pastsays"), "");
  await p.press("past"); assert.match(p.text("pastsays"), /\$5\.00 came in, \$0\.00 went out/); await p.press("open"); assert.equal(lines(p).length, 1); // nothing changed: it stays
  // Another token that was taken out is in the list, and the sum says which money it is about.
  const { w } = p; await p.ask.alone(() => w.call(MockToken, w.token2, "mint", [w.vault, 7n])); p.$("at").value = w.vault; await p.press("open");
  await p.land(W.withdrawCall(await p.state(w.vault), demoOwner, { to: HOME, amount: 7n, what: w.token2 })); await p.press("past");
  assert.match(lines(p)[0], /took out another token/); assert.match(p.text("pastsays"), /^Its agent paid nothing yet\. In USD₮0: \$10\.00 came in, \$0\.00 went out/);
});

test("older payments come ten at a time, the sum only when all of them are there", async () => {
  const p = await open({ hash: (w) => `#${w.vault}` }), s = await p.state(p.w.vault); await p.land(W.setRulesCall(s, demoOwner, { ...s.rules, perDay: 30 }));
  for (let n = 0; n < 12; n++) await paysFrom(p, n, usd(0.01));
  await p.press("past"); assert.equal(lines(p).filter((l) => /The agent paid/.test(l)).length, 10); assert.equal(p.$("pastmore").hidden, false); assert.doesNotMatch(p.text("pastsays"), /came in/);
  p.hook = (m) => { if (m === "eth_getLogs") throw new Error("node down"); }; await p.press("older"); assert.match(p.text("pastsays"), /node down/); p.hook = () => {};
  await p.press("older"); assert.equal(lines(p).filter((l) => /The agent paid/.test(l)).length, 12); assert.equal(p.$("pastmore").hidden, true); assert.equal(p.focused, p.$("pastlist"));
  assert.match(p.text("pastsays"), /^\$10\.00 came in, \$0\.12 went out, and \$9\.88 is there/);
});

test("what wasn't looked at is said, and then there is no sum and no word that nothing was paid", async () => {
  const p = await open({ hash: (w) => `#${w.vault}` }), s = await p.state(p.w.vault); await p.land(W.setRulesCall(s, demoOwner, { ...s.rules, perDay: 4_000_000_000 })); await paysFrom(p, 2000, usd(0.01));
  await p.press("past"); assert.match(p.text("pastsays"), /^This page found no payments of its agent in what it looked at\. Of a day with more than 1,000/); assert.doesNotMatch(p.text("pastsays"), /came in|nothing/);
  const q = await open({ hash: (w) => `#${w.vault}` }); for (let i = 0; i < 21; i++) await q.land(W.withdrawCall(await q.state(q.w.vault), demoOwner, { to: HOME, amount: 1n }));
  await q.press("past"); assert.match(q.text("pastsays"), /^This page found no payments.*Not everything from before \d+ \w+ 20\d\d.* UTC is here\./); assert.doesNotMatch(q.text("pastsays"), /came in/);
});

test("a vault that my factory didn't make tells nothing about itself here", async () => {
  const p = await open(), vault = await newVault(p), trap = await trapFor(p, vault); p.$("at").value = trap; await p.press("open");
  await p.press("past"); assert.match(p.text("pastsays"), /^My factory didn't make this vault/); assert.equal(lines(p).length, 0); assert.equal(p.$("pastpart").hidden, true);
});

test("the example opens my own vault, with what its agent paid", async () => {
  const p = await open(), mine = "7769f18201bd949c9afc87067cbe088e5618fb32", its = p.w.vault.slice(2).toLowerCase(); await paysFrom(p, 0, usd(0.01));
  const swap = (x, a, b) => JSON.parse(JSON.stringify(x).replace(new RegExp(a, "gi"), b)); // in this world it is another address
  p.hook = async (m, _a, _real, all) => swap(await p.ask(m, swap(all, mine, its)), its, mine);
  await p.press("mineis"); await until(() => lines(p).length); assert.match(p.location.hash, new RegExp(mine, "i")); assert.match(p.text("facts"), new RegExp(mine, "i"));
  assert.match(lines(p)[0], /The agent paid \$0\.01 to shop\.example/); assert.equal(lines(p).length, 2);
});

// ---- a badge together with a new vault
const ticked = async (p) => { await p.press("newkey"); p.key = p.saved().at(-1).text; await p.give("check", p.key); p.$("withbadge").checked = true; };
const signs = (p) => { const asked = []; p.sign = (real) => { asked.push(p.posts.length + p.sent().length); return real(); }; return asked; };

test("the badge with the vault: the wallet signs one text first, and then both go to X Layer in one press", async () => {
  const p = await open({ sender: true }), asked = signs(p); assert.equal(p.$("badgerow").hidden, false); await ticked(p); let held = null;
  p.sender = async (b) => { if (held === null && !isBadge(p, b)) { held = ""; await p.$("fund").onsubmit({ preventDefault() {} }); held = p.text("actout"); } }; await p.press("create"); assert.equal(held, ""); p.sender = true; const vault = p.$("at").value;
  assert.match(p.text("createout"), /^Your vault is there/); await until(() => /^The badge is in the wallet/.test(p.text("createbadge")));
  assert.deepEqual(asked, [0]); assert.equal(p.posts.length, 2); assert.equal(p.sent().length, 0); // the wallet signed before anything was sent, and sent nothing
  const b = await badge(p, vault); assert.deepEqual([b.holder, b.current], [HOME, true]); await until(() => new RegExp(`badge${HOME}`).test(p.text("facts")));
  // The next one only when it is ticked again.
  assert.equal(p.$("withbadge").checked, false); await p.press("create"); assert.notEqual(p.$("at").value, vault); assert.equal(asked.length, 1); assert.equal((await badge(p)).holder, null); assert.equal(p.text("createbadge"), "");
});

test("without a tick nobody is asked for a badge; without a wallet or a badge contract it isn't offered", async () => {
  const p = await open({ sender: true }), asked = signs(p); await newVault(p); assert.deepEqual([asked.length, p.posts.length, (await badge(p)).holder], [0, 1, null]);
  const q = await open({ sender: true, wallet: false }); assert.equal(q.$("badgerow").hidden, true); q.$("withbadge").checked = true; await newVault(q); assert.equal(q.posts.length, 1); assert.match(q.text("createout"), /^Your vault is there/);
  const r = await open({ sender: true, server: (w, code, json) => { const { vault_badge, ...d } = listAnswer(w, code); return json(d); } }); assert.equal(r.$("badgerow").hidden, true);
});

test("a no to the badge sends nothing, and the same vault can be made without it", async () => {
  const p = await open({ sender: true }); p.sign = () => { throw Object.assign(new Error("no"), { code: 4001 }); }; await ticked(p); await p.press("create");
  assert.match(p.text("createout"), /You said no in your wallet\. Nothing was sent\. To make the vault without a badge, take the tick away/); assert.equal(p.posts.length, 0);
  const told = p.text("createat"), files = p.saved().length; p.$("withbadge").checked = false; await p.press("create"); assert.match(p.text("createout"), /^Your vault is there/); assert.ok(told.includes(p.$("at").value)); assert.equal(p.saved().length, files);
  // And it holds nothing up: the button below works.
  p.sign = null; await p.press("badge"); assert.match(p.text("badgeout"), /^The badge is in the wallet/);
});

test("the vault is there when its badge isn't, and the page says how to do it later", async () => {
  const p = await open({ sender: true }); p.sender = (b, json) => (b.to.toLowerCase() === p.w.badge.toLowerCase() ? json({ error: "sanctioned", message: "Not for that address." }, 403) : undefined);
  await ticked(p); await p.press("create"); assert.match(p.text("createout"), /^Your vault is there/); await until(() => /^Your vault 0x\w{40} is there, but this page doesn't see its badge.*Not for that address.*do it later/.test(p.text("createbadge")));
  assert.equal(p.posts.length, 2); p.sender = true; await p.press("badge"); assert.equal((await badge(p)).holder, HOME);
});

test("a server whose node doesn't know the new vault yet is asked again for the badge, with the same signature", async () => {
  const p = await open({ sender: true }), asked = signs(p); let n = 0;
  p.sender = (b, json) => (b.to.toLowerCase() === p.w.badge.toLowerCase() && n++ < 2 ? json({ error: "not_a_vault", message: "no vault" }, 404) : undefined);
  await ticked(p); await p.press("create"); await until(() => /^The badge is in the wallet/.test(p.text("createbadge"))); assert.deepEqual([n, asked.length], [3, 1]); assert.equal((await badge(p)).holder, HOME);
  // Lost answers are not sent again.
  const q = await open({ sender: true }); let m = 0; q.sender = (b, json) => (b.to.toLowerCase() === q.w.badge.toLowerCase() ? (m++, json({ error: "unclear", message: "?" }, 503)) : undefined);
  await ticked(q); await q.press("create"); await until(() => /may have been sent/.test(q.text("createbadge"))); assert.equal(m, 1);
});

test("while the wallet takes its time over the badge, another vault's agent can be stopped; the new vault comes after", async () => {
  const p = await open({ sender: true }), first = await newVault(p); let answer; const asked = new Promise((r) => { p.sign = (real) => { r(); return new Promise((go) => { answer = () => go(real()); }); }; });
  p.$("withbadge").checked = true; const making = p.press("create"); await asked; await p.press("badge"); assert.equal(p.text("badgeout"), ""); // one badge at a time
  await p.press("stop"); assert.equal((await p.state(first)).rules.perDay, 0); answer(); await making; const second = p.$("at").value; assert.notEqual(second, first);
  await until(() => /^The badge is in the wallet/.test(p.text("createbadge"))); assert.deepEqual([(await badge(p, second)).holder, (await badge(p, first)).holder], [HOME, null]);
});

test("with one's own wallet: a text, the vault and the badge; a clock that is wrong gets nothing signed", async () => {
  const p = await open(), asked = signs(p); await ticked(p); await p.press("create"); await until(() => /^The badge is in the wallet/.test(p.text("createbadge"))); assert.deepEqual([asked.length, p.sent().length, (await badge(p)).holder], [1, 2, HOME]);
  const q = await open({ sender: true }), none = signs(q); await ticked(q); q.hook = async (m, _a, real) => (m === "eth_getBlockByNumber" ? { ...(await real()), timestamp: `0x${Math.floor(Date.now() / 1000 + 86400).toString(16)}` } : undefined);
  await q.press("create"); assert.match(q.text("createout"), /5 minutes apart/); assert.deepEqual([none.length, q.posts.length], [0, 0]);
});

test("a vault that could not be made lets the next badge through, and a badge that never goes is given up", async () => {
  const p = await open({ sender: true }), first = await newVault(p), isBadge = (b) => b.to.toLowerCase() === p.w.badge.toLowerCase(); let n = 0;
  p.sender = (b, json) => (isBadge(b) ? undefined : json({ error: "refused", message: "Not now." }, 409)); p.$("withbadge").checked = true;
  p.$("day").value = "7"; await p.press("create"); assert.match(p.text("createout"), /Not now\./); assert.equal((await badge(p, first)).holder, null);
  await p.press("badge"); assert.match(p.text("badgeout"), /^The badge is in the wallet/); assert.equal((await badge(p, first)).holder, HOME);
  p.sender = (b, json) => (isBadge(b) ? (n++, json({ error: "not_a_vault", message: "No vault there." }, 404)) : undefined);
  await p.press("create"); await until(() => /^Your vault 0x\w{40} is there, but.*No vault there/.test(p.text("createbadge"))); assert.equal(n, 4);
});

test("a vault with a badge waits for a badge that is on its way, and sends nothing", async () => {
  const p = await open({ sender: true }); await newVault(p); let answer; const asked = new Promise((r) => { p.sign = (real) => { r(); return new Promise((go) => { answer = () => go(real()); }); }; });
  const one = p.press("badge"), n = p.posts.length; await asked; p.$("withbadge").checked = true; await p.press("create");
  assert.match(p.text("createout"), /Another badge is still on its way\. Nothing was sent/); assert.equal(p.posts.length, n); answer(); await one; assert.match(p.text("badgeout"), /^The badge is in the wallet/);
});

const isBadge = (p, b) => b.to.toLowerCase() === p.w.badge.toLowerCase(), refusal = { code: 4001 };
const slowSign = (p) => { const s = {}; s.asked = new Promise((r) => { p.sign = (real) => { r(); return new Promise((go) => { s.answer = () => go(real()); }); }; }); return s; };

test("a vault that came after a lost answer is found first, also when the wallet then says no to its badge", async () => {
  const p = await open({ sender: true }); let late = null; p.sender = (b, json) => { late = b; return json({ error: "unclear", message: "?" }, 503); };
  await p.press("newkey"); await p.give("check", p.saved().at(-1).text); await p.press("create"); assert.match(p.text("createout"), /doesn't show the vault yet/);
  await p.land(late); p.$("withbadge").checked = true; p.sign = () => { throw Object.assign(new Error("no"), refusal); }; await p.press("create");
  assert.match(p.text("createout"), /^Your vault is there/); assert.match(p.text("createbadge"), /^Your vault 0x\w{40} is there, but.*You said no in your wallet.*do it later/); assert.doesNotMatch(p.text("createbadge"), /take the tick away/); assert.ok(p.text("createbadge").includes(p.$("at").value));
});

test("a vault that comes while the wallet takes its time over the badge is found, signed or not", async () => {
  for (const signed of [true, false]) {
    const p = await open(); let late = null; p.hook = (m) => (m === "eth_getTransactionReceipt" ? null : undefined); await p.press("newkey"); await p.give("check", p.saved().at(-1).text);
    const real = p.$; p.before = (tx) => { late = tx; throw Object.assign(new Error("gone"), { hash: `0x${"ab".repeat(32)}` }); }; await p.press("create"); assert.ok(late, real("createout").textContent);
    p.before = null; p.hook = () => {}; const s = slowSign(p); p.$("withbadge").checked = true; const making = p.press("create"); await s.asked; await p.land(late);
    if (signed) s.answer(); else { p.$("withbadge").checked = false; p.$("withbadge").onchange(); }
    await making; assert.match(p.text("createout"), /^Your vault is there/); assert.match(p.text("createat"), /^Its address/); assert.equal((await p.state(p.$("at").value)).vault, p.$("at").value);
    if (signed) { await until(() => /^The badge is in the wallet/.test(p.text("createbadge"))); assert.equal((await badge(p)).holder, HOME); } else assert.equal((await badge(p)).holder, null);
  }
});

test("the page says how often one's own wallet will ask, with and without a badge", async () => {
  const p = await open(); assert.match(p.text("how"), /confirm one transaction/); p.$("withbadge").checked = true; p.$("withbadge").onchange(); assert.match(p.text("how"), /sign a text, and then to confirm two transactions/);
  await ticked(p); await p.press("create"); await until(() => /^The badge is in the wallet/.test(p.text("createbadge"))); assert.equal(p.sent().length, 2); assert.match(p.text("how"), /confirm one transaction/);
});

test("a badge that fails late names its own vault, and the next vault begins with a clean line", async () => {
  const p = await open({ sender: true }); let answer; p.sender = (b, json) => (isBadge(p, b) ? new Promise((r) => { answer = () => r(json({ error: "sanctioned", message: "Not for that address." }, 403)); }) : undefined);
  await ticked(p); await p.press("create"); const first = p.$("at").value; await until(() => answer); await p.press("create"); const second = p.$("at").value; assert.notEqual(second, first);
  answer(); await until(() => /Not for that address/.test(p.text("createbadge"))); assert.ok(p.text("createbadge").includes(first)); assert.ok(!p.text("createbadge").includes(second));
  p.sender = (b, json) => json({ error: "refused", message: "Not now." }, 409); await p.press("create"); assert.match(p.text("createout"), /Not now/); assert.equal(p.text("createbadge"), "");
});

test("a stop that fails while the wallet takes its time isn't forgotten when the new vault opens; one on its way goes first", async () => {
  const p = await open({ sender: true }), first = await newVault(p), s = slowSign(p); p.$("withbadge").checked = true; const making = p.press("create"); await s.asked;
  p.refuse = true; p.sender = (b, json) => (b.to.toLowerCase() === first.toLowerCase() ? json({ error: "refused", message: "X Layer would refuse this." }, 409) : undefined); await p.press("stop"); s.answer(); await making;
  assert.ok(p.text("actout").startsWith(`The vault you had open before (${first}): `)); assert.match(p.text("actout"), /would refuse this/); assert.equal(p.$("actout").className, "no"); assert.equal((await p.state(first)).rules.perDay, 5);
  // The same words as before the wait, and a question that is still open.
  await until(() => /^The badge is in the wallet/.test(p.text("createbadge"))); const again = p.$("at").value, other = slowSign(p); p.sender = (b, json) => (b.to.toLowerCase() === again.toLowerCase() ? json({ error: "refused", message: "X Layer would refuse this." }, 409) : undefined); await p.press("stop"); const said = p.text("actout");
  p.$("withbadge").checked = true; const more = p.press("create"); await other.asked; await p.press("stop"); assert.equal(p.text("actout"), said); other.answer(); await more; assert.equal(p.text("actout"), `The vault you had open before (${again}): ${said}`);
  await until(() => /^The badge is in the wallet/.test(p.text("createbadge"))); const rich = p.$("at").value, third = slowSign(p); await p.mint(rich, usd(3)); await p.press("open"); await p.give("keyfile", p.key); await until(() => !p.$("owneracts").hidden); p.$("withbadge").checked = true; const four = p.press("create"); await third.asked;
  p.$("outto").value = TO; p.$("outby").value = "1"; await p.press("out"); assert.match(p.text("actout"), /^Send \$1\.00/); third.answer(); await four; assert.equal(p.text("actout"), "");
  const q = await open({ sender: true }), one = await newVault(q), t = slowSign(q), order = []; q.$("withbadge").checked = true; const next = q.press("create"); await t.asked; let go;
  q.sender = async (b) => { const stop = b.to.toLowerCase() === one.toLowerCase(); order.push(stop ? "stop" : isBadge(q, b) ? "badge" : "vault"); if (stop) await new Promise((r) => { go = r; }); };
  const stopping = q.press("stop"); await until(() => go); t.answer(); await new Promise((r) => setTimeout(r, 60)); assert.deepEqual(order, ["stop"]); go(); await stopping; await next;
  await until(() => /^The badge is in the wallet/.test(q.text("createbadge"))); assert.deepEqual(order, ["stop", "vault", "badge"]); assert.equal((await q.state(one)).rules.perDay, 0); assert.match(q.text("actout"), /had open before.*Stopped/); assert.ok(q.$("actout").kids.some((k) => /^https:.*\/tx\/0x/.test(k.href ?? "")), "the link to the transaction stays");
  // Another vault was opened while it waited: the line names the vault that it is about, once.
  const r = await open({ sender: true }), a = await newVault(r), b = (await r.press("create"), r.$("at").value), u = slowSign(r); r.$("withbadge").checked = true; const last = r.press("create"); await u.asked;
  r.$("at").value = a; await r.press("open"); await r.give("keyfile", r.key); await until(() => !r.$("owneracts").hidden); await r.press("stop"); assert.match(r.text("actout"), /^Stopped/); u.answer(); await last;
  assert.ok(r.text("actout").startsWith(`The vault you had open before (${a}): Stopped`)); assert.ok(!r.text("actout").includes(b)); assert.equal((await r.state(b)).rules.perDay, 5);
  const v = await open({ sender: true }), c = await newVault(v), d = (await v.press("create"), v.$("at").value), x = slowSign(v); let on; v.$("withbadge").checked = true; const end = v.press("create"); await x.asked;
  v.sender = async (b) => { if (b.to.toLowerCase() === d.toLowerCase()) await new Promise((go) => { on = go; }); }; const slow = v.press("stop"); await until(() => on); v.$("at").value = c; await v.press("open"); on(); await slow;
  assert.ok(v.text("actout").startsWith(`The vault you had open before (${d}): Stopped`)); x.answer(); await end; assert.equal(v.text("actout").match(/had open before/g).length, 1); assert.ok(v.text("actout").includes(d));
});

test("the tick can go away: a wallet that never answers holds no vault up, and nobody gets a badge after it", async () => {
  const p = await open({ sender: true }), s = slowSign(p); await ticked(p); const making = p.press("create"); await s.asked; assert.match(p.text("createout"), /Take the tick away/);
  p.$("withbadge").checked = false; p.$("withbadge").onchange(); await making; assert.match(p.text("createout"), /^Your vault is there/); s.answer(); await new Promise((r) => setTimeout(r, 30)); assert.equal(p.posts.length, 1); assert.equal((await badge(p)).holder, null);
  p.sign = null; await p.press("badge"); assert.match(p.text("badgeout"), /^The badge is in the wallet/);
  // Also while the wallet still asks for permission: after that it is asked for nothing any more.
  const o = await open({ sender: true }), none = signs(o), real = o.box.ethereum.request; let yes; o.box.ethereum.request = async (c) => { if (c.method === "eth_requestAccounts") await new Promise((go) => { yes = go; }); return real(c); };
  await ticked(o); const waits = o.press("create"); await until(() => yes); assert.match(o.text("createout"), /permission.*Take the tick away/); o.$("withbadge").checked = false; o.$("withbadge").onchange(); await waits; assert.match(o.text("createout"), /^Your vault is there/);
  yes(); await new Promise((r) => setTimeout(r, 60)); assert.deepEqual([none.length, o.posts.length], [0, 1]);
  // Away and back again: nothing was signed, and the page says so.
  const n = await open({ sender: true }), w = slowSign(n); await ticked(n); const back = n.press("create"); await w.asked; n.sender = () => { n.$("withbadge").checked = true; }; n.$("withbadge").checked = false; n.$("withbadge").onchange(); await back;
  assert.match(n.text("createout"), /^Your vault is there/); assert.match(n.text("createbadge"), /You took the tick away.*do it later/); assert.equal(n.posts.length, 1);
  const q = await open({ sender: true }); await ticked(q); q.sender = (b) => { if (!isBadge(q, b)) q.$("withbadge").checked = false; }; await q.press("create"); assert.match(q.text("createout"), /^Your vault is there/); assert.equal(q.posts.length, 1); assert.equal((await badge(q)).holder, null);
  await q.press("badge"); assert.match(q.text("badgeout"), /^The badge is in the wallet/);
});

test("a badge: what the wallet signed too long ago isn't sent; a node that is a block late is asked again, for one's own wallet too", async () => {
  const p = await open({ sender: true }); p.sign = async (real) => { const said = await real(), now = Date.now; p.box.Date = class extends Date { static now() { return now() + 15 * 60_000; } }; return said; };
  await ticked(p); await p.press("create"); await until(() => /more than 14 minutes/.test(p.text("createbadge"))); assert.equal(p.posts.length, 1); assert.doesNotMatch(p.text("createbadge"), /could still send it/);
  const q = await open(); let n = 0; await ticked(q); q.hook = (m, a) => { if (m === "eth_call" && a.to?.toLowerCase() === q.w.badge.toLowerCase() && a.from && n++ < 2) throw Object.assign(new Error("execution reverted"), { code: 3, data: toFunctionSelector("NotAVault()") }); };
  await q.press("create"); await until(() => /^The badge is in the wallet/.test(q.text("createbadge"))); assert.ok(n > 2); assert.equal((await badge(q)).holder, HOME);
});
