// The owner's tool: one saved file (owner-tool.html with this in it, public/vault-owner-tool.html) that takes money out of a vault or stops its
// agent without x402 Doctor. It asks X Layer's nodes and nobody else, and keeps working when this website is gone. X Layer wants a network fee
// in OKB, so the tool has a small account for that, made from the owner's key: nothing more to keep, and it has no power over the vault.
import { concatHex, formatUnits, keccak256, parseUnits, stringToHex } from "viem";
import * as W from "./wallet.mjs";
import { qr } from "./page.mjs";
import deployments from "./deployments.json" with { type: "json" };

export const URLS = ["https://rpc.xlayer.tech", "https://xlayerrpc.okx.com", "https://xlayer.drpc.org"];
// What it takes out, in the order of the choices on the page. OKB is no token: for the contract it is the zero address.
const KINDS = [{ name: "USD₮0", address: W.TOKEN.address }, ...W.OTHERS, { name: "OKB", address: W.zeroAddress, okb: true }];
const LEAST_GAS = 700_000n; // more than a withdrawal or a stop takes (about 240,000)

/** The account that pays the network fee: always the same one for the same key file. The hash goes one way, so this key says nothing about the owner's. */
export function feeAccount(text) {
  W.openOwner(text); // says so when it isn't a key file, or a damaged one
  return W.privateKeyToAccount(keccak256(concatHex([stringToHex("fizzl-vault-fee-account/1:"), JSON.parse(text).seed])));
}
/** An amount of OKB as text. `up`: rounded up, for what something costs at most. */
export function okb(wei, up = false) {
  const unit = 10n ** 10n, n = (wei + (up ? unit - 1n : 0n)) / unit, d = String(n % 10n ** 8n).padStart(8, "0").replace(/0+$/, "");
  return `${n / 10n ** 8n}${d ? `.${d}` : ""}`;
}
const gasPrice = async (ask) => (BigInt(await ask("eth_gasPrice", [])) * 3n) / 2n;

/** A transaction that the account can send and pay for now. X Layer is asked first whether it would go through. `all`: all its OKB, but for the fee
 *  and one percent, in case a node wants a little more. `least`: a price that is surely more than that of the one it takes the place of. */
export async function prepare(ask, account, { to, data = "0x", value = 0n, all = false }, least = 0n) {
  const from = account.address, [asked, nonce, balance] = await Promise.all([gasPrice(ask), ask("eth_getTransactionCount", [from, "latest"]), ask("eth_getBalance", [from, "latest"]).then(BigInt)]), price = asked > least ? asked : least;
  let gas; try { gas = (BigInt(await ask("eth_estimateGas", [{ from, to, data, value: `0x${(all ? 1n : value).toString(16)}` }])) * 12n) / 10n; } catch (e) {
    const said = W.reason(e); if (said === null) throw e;
    throw new Error(`X Layer would refuse this now (${said}). Nothing was sent.`);
  }
  const fee = gas * price, rest = balance - fee - balance / 100n;
  if (balance < fee + value || (all && rest <= 0n)) throw new Error(`The account for the fee has ${okb(balance)} OKB, and this takes up to about ${okb(fee, true)} OKB. Nothing was sent.`);
  return { to, data, value: all ? rest : value, gas, gasPrice: price, nonce: Number(nonce), chainId: W.V.X_LAYER, type: "legacy", fee };
}
// What a node says to a signed transaction. "no": a refusal that is known to be one. "other": its number is used or taken by another one. "open":
// anything else that it says, as it may have passed it on all the same. Silence says nothing (null).
const answerTo = ({ cause }) => (cause?.name !== "Error" || typeof cause.code !== "number" ? null : /nonce too low|replacement transaction underpriced/i.test(cause.message) ? "other" : /insufficient funds|intrinsic gas|underpriced|exceeds block gas|fee cap/i.test(cause.message) ? "no" : "open");
/** Gives one signed transaction to every node, again and again the same one, until X Layer has it: "done" or "refused" in a block, "not_sent" when the
 *  nodes that answer all say no, "other" when another one of this account came first, or "unclear". It never signs: what is unclear can be given to
 *  this again, and can only happen once. `open`: a node may have it already. A node that hangs is not waited for. */
export async function deliver(nodes, raw, { pause, rounds = 45, open = false, enough = () => false }) {
  const hash = keccak256(raw), asking = new Set();
  const each = async (method, param, then) => {
    const all = nodes.filter((n) => !asking.has(n)).map(async (n) => { asking.add(n); try { then(await n(method, [param])); } catch (e) { then(null, e); } asking.delete(n); });
    await Promise.race([Promise.all(all), pause(4000)]);
  };
  let said = [];
  for (let i = 0; i < rounds && !enough(i); i++) {
    if (i % 5 === 0) { said = []; await each("eth_sendRawTransaction", raw, (_r, e) => said.push(e ? answerTo(e) : "open")); open ||= said.includes("open"); }
    await pause(2000);
    let found; await each("eth_getTransactionReceipt", hash, (r) => { if (r?.status) found = r.status; });
    if (found) return found === "0x1" ? "done" : "refused";
    if (!open && said.includes("other") && i >= 15) return "other"; // it can be in a block already, and the node slow to show it
    if (!open && said.includes("no") && !said.includes("other") && i >= 2) return "not_sent";
  }
  return "unclear";
}
const END = {
  unclear: "X Layer has not confirmed it yet, and it can still happen. Keep this page open and press the button again to look: that doesn't send it twice.",
  refused: "X Layer refused it. Press Look before you try once more.",
  not_sent: "X Layer's nodes did not take it. Press Look before you try once more.",
  other: "Another transaction of this tool is on its way or came first, from this page or from one you had open before. Wait a few minutes and press Look before you do this again.",
  too_late: "It did not go through, and now it can't any more. You can do it again.",
  moved: "The vault changed, and X Layer doesn't show whether it was by this. Look at the address it was for before you do it again.",
  not_shown: "X Layer says that it went through, but doesn't show it in the vault yet. Press Look in a minute, and don't do it again before that.",
};

/** The page. `$`: an element by its id. The rest is there for the tests. */
export function start({ $, at = deployments.xlayer, fetchImpl, clock = () => Math.floor(Date.now() / 1000), pause = (ms) => new Promise((r) => setTimeout(r, ms)), later = (f, ms) => setTimeout(f, ms), copy = (t) => navigator.clipboard.writeText(t) }) {
  let key = null, account = null, shown = null, have = [], sure = {}, waiting = null, busy = "", stopNext = false, over = 0n, sentBack = false, ticking = false;
  const urls = () => { const own = $("node").value.trim(); if (own && !/^https?:\/\/\S+$/.test(own)) throw new Error("The address of a node starts with https://"); return own ? [own, ...URLS] : URLS; };
  const ask = (method, params) => W.rpc(urls(), fetchImpl)(method, params), nodes = () => urls().map((u) => W.rpc([u], fetchImpl));
  const say = (id, text, cls = "soft") => { $(id).className = cls; $(id).textContent = text; };
  const same = (a, b) => a.toLowerCase() === b.toLowerCase();
  const stopped = (r) => r.perDay === 0 || r.perPayment === 0n || r.agent === W.zeroAddress;
  const money = (kind, n) => (KINDS[kind].okb ? `${okb(n)} OKB` : `${W.dollars(n)} of ${KINDS[kind].name}`);
  // One thing at a time, with the key and the vault held as they are, and what goes wrong is said next to the button. Stopping the agent is never
  // forgotten: pressed while something else is on its way, it comes right after.
  const hold = (id) => { busy = id; for (const f of ["keyfile", "paste", "at", "kind", "node"]) $(f).disabled = Boolean(id); };
  const act = (id, out, what) => { $(id).onclick = async (e) => {
    e?.preventDefault?.();
    if (busy) { if (id !== busy) say(out, id === "stop" ? "The agent is stopped right after the one before…" : "One moment: something else is on its way. Press again after that.", "ask"); stopNext ||= id === "stop" && id !== busy; return; }
    hold(id); $(id).setAttribute("aria-disabled", "true");
    try { await what(); } catch (x) { say(out, x?.shortMessage || x?.message || "Something went wrong. Try again.", "no"); }
    $(id).setAttribute("aria-disabled", "false"); hold("");
    if (stopNext) { stopNext = false; if (shown) await $("stop").onclick(); }
  }; };

  // ---- the key and the vault
  function open(text) {
    const k = W.openOwner(text), a = feeAccount(text);
    if (waiting && k.hash !== key.hash) throw new Error("Something is still on its way with the other key. Look at that first.");
    close(); key = k; account = a; $("paste").value = ""; say("keysays", "Your key is open, in this page only.", "ok");
    $("feeat").textContent = a.address; $("feeqr").src = qr(a.address);
  }
  const close = () => { shown = null; sure = {}; $("vault").hidden = true; };
  const withKey = (read) => async () => {
    try { open(await read()); } catch (e) { if (!waiting) { key = account = null; close(); } say("keysays", e.message, "no"); return; }
    if ($("at").value.trim()) await $("look").onclick();
  };
  const pick = withKey(() => $("keyfile").files[0].text());
  $("keyfile").onchange = async () => { if ($("keyfile").files[0]) await pick(); }; // none: the choice was called off
  $("paste").onchange = withKey(() => $("paste").value.trim());
  $("at").oninput = close;
  act("look", "looksays", async () => {
    say("looksays", "Reading X Layer…");
    const vault = $("at").value.trim();
    if (!key) throw new Error("Open your key file first.");
    if (!W.isAddress(vault)) throw new Error("That is not the address of a vault. It starts with 0x and has 42 characters.");
    if (await ask("eth_chainId", []) !== "0xc4") throw new Error("This node is not one of X Layer.");
    const s = await W.readVault(ask, vault, at);
    if (!s) throw new Error("There is no Fizzl Agent Vault at this address on X Layer.");
    if (s.ownerHash !== key.hash) throw new Error("This key file is not of this vault's owner. Another key file may be.");
    sure = {}; sentBack = false; await show(s); say("looksays", ""); $("vault").hidden = false; await fee(); watch();
  });
  async function show(s) {
    const o = await W.allOthers(ask, s); shown = s; have = [s.balance, ...o.map((x) => x.amount), s.okb];
    const more = KINDS.map((k, i) => i).filter((i) => i && have[i] > 0n), unread = o.filter((x) => x.amount === null).map((x) => x.name);
    $("holds").textContent = `${W.dollars(s.balance)} in this vault${more.length ? `, and ${more.map((i) => money(i, have[i])).join(" and ")}` : ""}.`;
    $("unread").textContent = unread.length ? `X Layer didn't show whether there is also ${unread.join(" or ")} in it. Press Look again before you leave anything behind.` : "";
    $("rules").textContent = stopped(s.rules) ? "The agent is stopped: it can't pay." : `The agent may pay at most ${W.dollars(s.rules.perPayment)} a payment, ${s.rules.perDay} payments a day.`;
    $("agent").textContent = `The agent's address: ${s.rules.agent}`;
    $("stop").hidden = stopped(s.rules); $("kindrow").hidden = !more.length; if (!more.length) $("kind").value = "0";
    $("kind").onchange();
  }
  $("kind").onchange = () => { const i = Number($("kind").value), n = have[i]; $("by").value = n > 0n ? (KINDS[i].okb ? formatUnits(n, 18) : W.typed(n)) : ""; };

  // ---- the fee
  async function fee() {
    const [balance, price] = await Promise.all([ask("eth_getBalance", [account.address, "latest"]).then(BigInt), gasPrice(ask)]), least = LEAST_GAS * price, usual = 10n ** 15n;
    $("rest").hidden = balance === 0n;
    if (sentBack) { $("fund").hidden = true; say("feesays", `It has ${okb(balance)} OKB left, and you are done. Press Look when you want to do more.`); return true; }
    const enough = balance >= least, want = least * 5n > usual ? least * 5n : usual;
    say("feesays", enough ? `It has ${okb(balance)} OKB. That is enough.` : `It has ${okb(balance)} OKB. Send it ${okb(want, true)} OKB over the network X Layer. This page sees by itself when it is there.`, enough ? "ok" : "soft");
    $("fund").hidden = enough; return enough;
  }
  // Looks every ten seconds until there is enough, one look at a time.
  function watch() {
    if (ticking) return; ticking = true;
    later(async () => { ticking = false; if (!shown) return; let enough = false; if (!busy) try { enough = await fee(); } catch { /* next time */ } if (!enough) watch(); }, 10_000);
  }
  act("copyfee", "feesays", async () => { await copy(account.address); say("feesays", "Copied."); });

  // ---- sending
  const read = async (vault) => { const s = await W.readVault(ask, vault, at); if (!s) throw new Error("X Layer didn't show the vault. Nothing was sent. Try again in a moment."); return s; };
  /** What was signed last, brought to an end, and told next to its own button. Until then it stays in `waiting`. */
  async function settle(rounds) {
    const w = waiting, { was } = w; $("tx").href = `https://www.oklink.com/x-layer/tx/${keccak256(w.raw)}`; $("txrow").hidden = false; say(w.out, "Sent. Waiting for X Layer… Keep this page open.");
    let end = await deliver(nodes(), w.raw, { pause, open: w.open, rounds, enough: (i) => stopNext && i >= 5 });
    let now = null; const look = async () => { now = was && await read(was.vault).catch(() => null); return now?.ownerNonce > was?.ownerNonce; }; // that vault, also when another one is open here now
    let moved = await look(); for (let i = 0; was && end === "done" && !moved && i < 5; i++) { await pause(1500); moved = await look(); }
    if (was && end === "done") { if (!moved || (w.kind === "stop" && !stopped(now.rules))) end = "not_shown"; }
    // Anybody may send what the owner signed. Did somebody, before this tool did? Then ours was refused, and it happened all the same.
    else if (moved) { const so = await w.happened(now).catch(() => null); end = so ? "done" : so === null ? "moved" : end === "unclear" ? "too_late" : end; }
    else if (end === "unclear" && now?.now > w.until) end = "too_late";
    else if (end === "unclear" && !was && Number(await ask("eth_getTransactionCount", [account.address, "latest"]).catch(() => 0)) > w.nonce) end = "other";
    w.open = true; if (end !== "unclear") { waiting = null; over = 0n; }
    if (end === "done" && w.kind === "back") sentBack = true;
    say(w.out, end === "done" ? w.text : END[end], end === "done" ? "ok" : "no");
    // What is said stays said when X Layer doesn't answer from here on.
    try { if (now && shown?.vault === was.vault) await show(now); await fee(); } catch { /* Look shows it */ } watch();
  }
  // Something else may still be on its way. True when that was this same button's: then the press only looked.
  async function first(kind, out) {
    if (!waiting) return false;
    const w = waiting; if (w.kind === kind) { await settle(); return true; }
    say(out, "First the one before…"); if (w.kind !== "back") await settle(kind === "stop" ? 6 : undefined);
    if (!waiting) return false;
    if (kind !== "stop" && w.kind !== "back") throw new Error("The one before is not confirmed yet. Press its button to look at it first.");
    // The new one has the same number, so only one of the two can happen. It pays more (`over`), so that the nodes take it instead.
    say(w.out, "X Layer never confirmed this, and you went on with something else. See above what is there now before you do it again.", "no"); waiting = null; over = (w.price * 5n) / 4n; return false;
  }
  // `question`: asked first, and again when it changed or the fee doubled. `owner`: the vault changes by it.
  async function go({ kind, out, button, question, make, text, happened, owner = true }) {
    $("txrow").hidden = true; say(out, "Asking X Layer…");
    const was = owner ? W.sameAsShown(shown, await read(shown.vault), clock()) : null;
    // Something the owner signed happened since: perhaps this very thing. Stopping twice does no harm, paying twice does.
    if (was && kind !== "stop" && was.ownerNonce !== shown.ownerNonce) { sure = {}; await show(was); throw new Error("The vault changed since it was shown: perhaps something you did before came through. What is in it now is above. Look at that first."); }
    const { fee, ...tx } = await prepare(ask, account, make(was), over);
    if (question && (sure.question !== question || fee > sure.fee * 2n)) { sure = { question, fee }; say(out, `${question} The network fee is at most about ${okb(fee, true)} OKB. Press ${button} again to do it.`, "ask"); return; }
    sure = {};
    waiting = { kind, raw: await account.signTransaction(tx), nonce: tx.nonce, price: tx.gasPrice, was, text, out, until: was?.now + 16 * 60, happened: (now) => happened(was, now) };
    await settle();
  }
  // Contracts of the vault and its money, which an exchange or an explorer can show next to an address of your own.
  const nowhere = (to) => [shown.vault, ...KINDS.map((k) => k.address), at.factory, at.list, at.code, at.badge].some((a) => a && same(a, to));
  const address = (id) => { const a = $(id).value.trim(); if (!W.isAddress(a)) throw new Error("Fill in the address it should go to. It starts with 0x and has 42 characters."); return W.getAddress(a); };
  act("stop", "stopsays", async () => { if (!(await first("stop", "stopsays"))) await go({ kind: "stop", out: "stopsays", text: "Stopped. The agent can't pay any more.", make: (now) => W.setRulesCall(now, key, { ...now.rules, perDay: 0 }), happened: async (_was, now) => stopped(now.rules) }); });
  act("take", "takesays", async () => {
    if (await first("take", "takesays")) return;
    const to = address("to"), kind = Number($("kind").value), { okb: coin, address: token } = KINDS[kind], typed = $("by").value.trim().replace(",", ".");
    if (coin && !/^\d{1,9}(\.\d{1,18})?$/.test(typed)) throw new Error("An amount of OKB is a number such as 0.05.");
    const amount = coin ? parseUnits(typed, 18) : W.units($("by").value);
    if (!coin && same(to, account.address)) throw new Error("That is this tool's own account for the fee. It can't send dollars on. Give the address of a wallet or an exchange.");
    if (nowhere(to)) throw new Error("Money sent to that address is lost or comes nowhere. Give the address of a wallet.");
    if (have[kind] === null) throw new Error(`X Layer didn't show how much ${KINDS[kind].name} there is. Press Look again.`);
    if (amount > have[kind]) throw new Error(`There is ${money(kind, have[kind])} in this vault.`);
    const order = { to, amount, what: token }, exact = coin ? `${formatUnits(amount, 18)} OKB` : money(kind, amount);
    await go({ kind: "take", out: "takesays", button: "Take it out", question: `Send ${exact} over X Layer to ${to}?`, text: `${exact} went to ${to}.`, make: (now) => W.withdrawCall(now, key, order), happened: (was, now) => W.wasWithdrawn(ask, was, now, order) });
  });
  act("back", "backsays", async () => {
    if (await first("back", "backsays")) return;
    const to = address("backto");
    if (same(to, account.address) || nowhere(to)) throw new Error("OKB sent to that address is lost or comes nowhere. Give the address of a wallet.");
    await go({ kind: "back", out: "backsays", button: "Send the OKB back", owner: false, question: `Send all the OKB that is left over X Layer to ${to}?`, text: `The OKB went to ${to}.`, make: () => ({ to, all: true }) });
  });
}
