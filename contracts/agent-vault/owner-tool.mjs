// The owner's tool: one saved file (owner-tool.html with this in it, public/vault-owner-tool.html) that takes money out of a vault or stops its
// agent without x402 Doctor. It asks X Layer's nodes and nobody else, and keeps working when this website is gone. X Layer wants a network fee
// in OKB, so the tool has a small account for that, made from the owner's key: nothing more to keep, and it has no power over the vault.
import { concatHex, keccak256, stringToHex } from "viem";
import * as W from "./wallet.mjs";
import { qr } from "./page.mjs";
import deployments from "./deployments.json" with { type: "json" };

export const URLS = ["https://rpc.xlayer.tech", "https://xlayerrpc.okx.com", "https://xlayer.drpc.org"];
const KINDS = [{ name: "USD₮0", address: W.TOKEN.address }, ...W.OTHERS];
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

/** A transaction that the account can send and pay for now. X Layer is asked first whether it would go through. */
export async function prepare(ask, account, { to, data = "0x", value = 0n, all = false }) {
  const from = account.address, [price, nonce, balance] = await Promise.all([gasPrice(ask), ask("eth_getTransactionCount", [from, "latest"]), ask("eth_getBalance", [from, "latest"]).then(BigInt)]);
  let gas; try { gas = (BigInt(await ask("eth_estimateGas", [{ from, to, data, value: `0x${(all ? 1n : value).toString(16)}` }])) * 12n) / 10n; } catch (e) {
    const said = W.reason(e); if (said === null) throw e;
    throw new Error(`X Layer would refuse this now (${said}). Nothing was sent.`);
  }
  const fee = gas * price;
  if (balance < fee + value || (all && balance <= fee)) throw new Error(`The account for the fee has ${okb(balance)} OKB, and this takes up to ${okb(fee, true)} OKB. Nothing was sent.`);
  return { to, data, value: all ? balance - fee : value, gas, gasPrice: price, nonce: Number(nonce), chainId: W.V.X_LAYER, type: "legacy", fee };
}
// A node's clear no to a signed transaction. Silence isn't one: it may have it all the same. "late": its number is used, so it may be in a block already.
const answerTo = ({ cause }) => (cause?.name !== "Error" || typeof cause.code !== "number" || /known|already/i.test(cause.message) ? "open" : /nonce too low/i.test(cause.message) ? "late" : "no");
/** Gives one signed transaction to every node, again and again the same one, until X Layer has it: "done", "refused", "not_sent" when every node said
 *  no to it, or "unclear". It never signs: what is unclear can be given to this again, and can only happen once. `open`: a node may have it already. */
export async function deliver(nodes, raw, { pause, rounds = 45, open = false }) {
  const hash = keccak256(raw); let said = [];
  for (let i = 0; i < rounds; i++) {
    if (i % 5 === 0) { said = await Promise.all(nodes.map((n) => n("eth_sendRawTransaction", [raw]).then(() => "open", answerTo))); open ||= said.includes("open"); }
    await pause(2000);
    for (const r of await Promise.all(nodes.map((n) => n("eth_getTransactionReceipt", [hash]).catch(() => null)))) if (r?.status) return r.status === "0x1" ? "done" : "refused";
    if (!open && i >= (said.includes("late") ? 15 : 2)) return "not_sent";
  }
  return "unclear";
}

/** The page. `$`: an element by its id. The rest is there for the tests. */
export function start({ $, at = deployments.xlayer, fetchImpl, clock = () => Math.floor(Date.now() / 1000), pause = (ms) => new Promise((r) => setTimeout(r, ms)), later = (f, ms) => setTimeout(f, ms), copy = (t) => navigator.clipboard.writeText(t) }) {
  let key = null, account = null, shown = null, have = [0n, 0n, 0n], sure = {}, waiting = null, busy = false, ticking = false;
  const urls = () => { const own = $("node").value.trim(); if (own && !/^https?:\/\/\S+$/.test(own)) throw new Error("The address of a node starts with https://"); return own ? [own, ...URLS] : URLS; };
  const ask = (method, params) => W.rpc(urls(), fetchImpl)(method, params), nodes = () => urls().map((u) => W.rpc([u], fetchImpl));
  const say = (id, text, cls = "soft") => { $(id).className = cls; $(id).textContent = text; };
  const same = (a, b) => a.toLowerCase() === b.toLowerCase();
  const stopped = (r) => r.perDay === 0 || r.perPayment === 0n || r.agent === W.zeroAddress;
  // One thing at a time, with the key and the vault held as they are, and what goes wrong is said next to the button.
  const hold = (on) => { busy = on; for (const id of ["keyfile", "paste", "at", "kind", "node"]) $(id).disabled = on; };
  const act = (id, out, what) => { $(id).onclick = async (e) => {
    e?.preventDefault?.(); if (busy) return; hold(true); $(id).setAttribute("aria-disabled", "true");
    try { await what(); } catch (x) { say(out, x?.shortMessage || x?.message || "Something went wrong. Try again.", "no"); }
    $(id).setAttribute("aria-disabled", "false"); hold(false);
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
  $("keyfile").onchange = withKey(() => $("keyfile").files[0].text());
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
    sure = {}; await show(s); say("looksays", ""); $("vault").hidden = false; await fee(); watch();
  });
  async function show(s) {
    const o = await W.allOthers(ask, s); shown = s; have = [s.balance, ...o.map((x) => x.amount ?? 0n)];
    const more = o.filter((x) => x.amount > 0n);
    $("holds").textContent = `${W.dollars(s.balance)} in this vault${more.length ? `, and ${more.map((x) => `${W.dollars(x.amount)} in ${x.name}`).join(" and ")}` : ""}.`;
    $("rules").textContent = stopped(s.rules) ? "The agent is stopped: it can't pay." : `The agent may pay at most ${W.dollars(s.rules.perPayment)} a payment, ${s.rules.perDay} payments a day.`;
    $("stop").hidden = stopped(s.rules); $("kindrow").hidden = !more.length; if (!more.length) $("kind").value = "0";
    $("kind").onchange();
  }
  $("kind").onchange = () => { const n = have[Number($("kind").value)]; $("by").value = n > 0n ? W.typed(n) : ""; };

  // ---- the fee
  async function fee() {
    const [balance, price] = await Promise.all([ask("eth_getBalance", [account.address, "latest"]).then(BigInt), gasPrice(ask)]), least = LEAST_GAS * price, usual = 10n ** 15n;
    const enough = balance >= least, want = least * 5n > usual ? least * 5n : usual;
    say("feesays", enough ? `It has ${okb(balance)} OKB. That is enough.` : `It has ${okb(balance)} OKB. Send it ${okb(want, true)} OKB over the network X Layer. This page sees by itself when it is there.`, enough ? "ok" : "soft");
    $("fund").hidden = enough; $("rest").hidden = balance === 0n; return enough;
  }
  // Looks every ten seconds until there is enough, one look at a time.
  function watch() {
    if (ticking) return; ticking = true;
    later(async () => { ticking = false; if (!shown) return; let enough = false; if (!busy) try { enough = await fee(); } catch { /* next time */ } if (!enough) watch(); }, 10_000);
  }
  act("copyfee", "feesays", async () => { await copy(account.address); say("feesays", "Copied."); });

  // ---- sending
  const read = async (vault) => { const s = await W.readVault(ask, vault, at); if (!s) throw new Error("X Layer didn't show the vault. Nothing was sent. Try again in a moment."); return s; };
  /** What was signed last, brought to an end. Until then nothing else is signed. True when this was the press of that same button. */
  async function first(kind, out) { if (!waiting) return false; const its = waiting.kind === kind; waiting.out = out; await settle(); return its; }
  async function settle() {
    const { raw, was, happened, text, out, until } = waiting, hash = keccak256(raw);
    $("tx").href = `https://www.oklink.com/x-layer/tx/${hash}`; $("txrow").hidden = false; say(out, "Sent. Waiting for X Layer…");
    let end = await deliver(nodes(), raw, { pause, open: waiting.open });
    let now = was && await read(was.vault).catch(() => null); // that vault, also when another one is open here now
    // Anybody may send what the owner signed. Did somebody, before this tool did? Then ours was refused, and it happened all the same.
    if (end !== "done" && now && now.ownerNonce > was.ownerNonce && await happened(now).catch(() => false)) end = "done";
    if (end === "unclear" && now?.now > until) end = "too_late";
    waiting.open = true;
    if (end === "unclear") throw new Error("X Layer has not confirmed it yet, and it can still happen. Press the button again to look: that doesn't send it twice.");
    waiting = null;
    if (end !== "done") throw new Error({ refused: "X Layer refused it. Look at the vault again before you try once more.", not_sent: "X Layer's nodes did not take it. Nothing was sent. Try again in a moment.", too_late: "It did not go through, and now it can't any more. You can do it again." }[end]);
    say(out, text, "ok");
    for (let i = 0; was && i < 5 && !(now?.ownerNonce > was.ownerNonce); i++) { await pause(1500); now = await read(was.vault).catch(() => null); }
    if (now && shown.vault === was.vault) await show(now);
    await fee(); watch();
  }
  // `question`: asked first, and again when it changed or the fee doubled. `owner`: the vault changes by it.
  async function go({ kind, out, button, question, make, text, happened, owner = true }) {
    $("txrow").hidden = true; say(out, "Asking X Layer…");
    const was = owner ? W.sameAsShown(shown, await read(shown.vault), clock()) : null, tx = await prepare(ask, account, make(was));
    if (question && (sure.question !== question || tx.fee > sure.fee * 2n)) { sure = { question, fee: tx.fee }; say(out, `${question} The network fee is at most ${okb(tx.fee, true)} OKB. Press ${button} again to do it.`, "ask"); return; }
    sure = {}; const { fee: _, ...sign } = tx;
    waiting = { kind, raw: await account.signTransaction(sign), was, text, out, until: was?.now + 16 * 60, happened: (now) => happened(was, now) };
    await settle();
  }
  const address = (id) => { const a = $(id).value.trim(); if (!W.isAddress(a)) throw new Error("Fill in the address it should go to. It starts with 0x and has 42 characters."); return W.getAddress(a); };
  act("stop", "stopsays", async () => { if (!(await first("stop", "stopsays"))) await go({ kind: "stop", out: "stopsays", text: "Stopped. The agent can't pay any more.", make: (now) => W.setRulesCall(now, key, { ...now.rules, perDay: 0 }), happened: async (_was, now) => stopped(now.rules) }); });
  act("take", "takesays", async () => {
    if (await first("take", "takesays")) return;
    const to = address("to"), amount = W.units($("by").value), kind = Number($("kind").value), { name, address: token } = KINDS[kind];
    if (same(to, account.address)) throw new Error("That is this tool's own account for the fee. It can't send dollars on. Give the address of a wallet or an exchange.");
    if (amount > have[kind]) throw new Error(`There is ${W.dollars(have[kind])} of ${name} in this vault.`);
    const order = { to, amount, what: token };
    await go({ kind: "take", out: "takesays", button: "Take it out", question: `Send ${W.dollars(amount)} of ${name} over X Layer to ${to}?`, text: `${W.dollars(amount)} of ${name} went to ${to}.`, make: (now) => W.withdrawCall(now, key, order), happened: (was, now) => W.wasWithdrawn(ask, was, now, order) });
  });
  act("back", "backsays", async () => {
    if (await first("back", "backsays")) return;
    const to = address("backto");
    if (same(to, account.address) || same(to, shown.vault) || to === W.zeroAddress || KINDS.some((k) => same(k.address, to))) throw new Error("OKB sent to that address is lost or comes nowhere. Give the address of a wallet.");
    await go({ kind: "back", out: "backsays", button: "Send the OKB back", owner: false, question: `Send all the OKB that is left over X Layer to ${to}?`, text: `The OKB went to ${to}.`, make: () => ({ to, all: true }) });
  });
}
