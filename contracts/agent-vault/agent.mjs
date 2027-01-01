// An agent that buys with a vault: fetch() for x402 sellers on X Layer, paid out of the vault (wallet.mjs, vault.mjs). For Node; the page
// does not use it. The agent's key can sign only what the vault allows, so a mistake in here costs at most one payment to a listed seller.
//
//   const pay = vaultPayer({ vault: "0x…", key: process.env.VAULT_AGENT_KEY, code: xlayer.code }); // xlayer: from deployments.json
//   const { response, payment } = await pay("https://…", {}, { max: "0.01" });
//
// A seller that takes USDC on Base and nothing on X Layer can be bought from as well: { through: FIZZL_PAY }. Then the vault pays Fizzl Pay,
// which is on the seller list, and Fizzl Pay pays the seller on Base (2% more, at least $0.002) and passes the answer on. It does that
// only for endpoints that passed the daily test for a week, the list's own rule. That last rule is kept by Fizzl's server, not by the chain.
// Not every seller's facilitator takes the signature of a contract, which is what a vault gives: it then answers with a 402 again.
// When such a seller takes USDC on Base too, { through: FIZZL_PAY, direct: false } leaves its X Layer option alone and goes that way. After a
// refusal: only once pay.landed(payment) says false. Until then the refused payment can still be sent, and both would be paid.
//
// When the owner linked an AFUEL wallet to the vault (/vault), { afuel: true } uses its free calls at x402 Doctor first. Used up, the call is paid.
//
// Before anything is sent, X Layer is asked whether this very payment would go through (amount, number of the day, seller on the list of
// now, balance). That question holds the signed payment, so the node that answers it could send it: it can only pay that seller, once.
// A payment that got no clear answer is never made again: it can be sent once more as it is (`again`), and the token takes it once.
import { randomUUID } from "node:crypto";
import { decodeFunctionResult, encodeFunctionData, getAddress, numberToHex, pad, parseAbi } from "viem";
import { DAY, X_LAYER, dayNonce } from "./vault.mjs";
import { TOKEN, agentHeaders, dollars, payment as signed, privateKeyToAccount, readVault, rpc, simulate, units } from "./wallet.mjs";

export const NETWORK = `eip155:${X_LAYER}`;
export const FIZZL_PAY = "https://buy.fizzl.eu/v1/pay";
const BASE_USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
/** Nothing was sent to the seller. */
export class NotPaid extends Error { constructor(code, message) { super(message); this.name = "NotPaid"; this.code = code; } }
const no = (code, message) => { throw new NotPaid(code, message); };
const b64 = { read: (s) => JSON.parse(Buffer.from(String(s), "base64").toString("utf8")), write: (o) => Buffer.from(JSON.stringify(o)).toString("base64") };
const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
const USED = "0x98de503528ee59b575ef0c0a2576a82497bfc029a5685b209e9ec333479b10a5", MOVED = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef"; // AuthorizationUsed, Transfer
const LOGS = 100; // blocks X Layer's nodes look through at a time
const STATE = parseAbi(["function authorizationState(address,bytes32) view returns (bool)"]);

/** What a 402 asks, when a vault can pay it: { required, option, onBase }. Only an "exact" payment in the vault's dollar on X Layer. */
export async function askedBy(response) {
  let required = null;
  try { const h = response.headers.get("payment-required"); required = h ? b64.read(h) : await response.clone().json(); } catch { /* no x402 */ }
  if (required?.x402Version !== 2 || !Array.isArray(required.accepts)) no("not_x402", "The answer is a 402, but not one of x402 version 2.");
  const onBase = required.accepts.some((a) => a?.scheme === "exact" && a.network === "eip155:8453" && same(a.asset, BASE_USDC));
  const option = required.accepts.find((a) => a?.scheme === "exact" && a.network === NETWORK && same(a.asset, TOKEN.address) && (a.extra?.assetTransferMethod ?? "eip3009") === "eip3009" && a.extra?.name === TOKEN.name && String(a.extra?.version) === TOKEN.version);
  if (!option) throw Object.assign(new NotPaid("no_option", "This seller doesn't take USD₮0 on X Layer in an \"exact\" payment."), { onBase });
  if (!/^[1-9]\d{0,30}$/.test(option.amount ?? "") || !/^0x[0-9a-fA-F]{40}$/.test(option.payTo ?? "")) no("not_x402", "The amount or the address in this 402 can't be right.");
  return { required, option, onBase };
}

/** pay(url, init, { max }) -> { response, payment }; payment is null when the seller asked no money. `ask` is one JSON-RPC call to X Layer. */
export function vaultPayer({ vault, key, code, doctor = "https://x402-doctor.fizzl.eu", ask = rpc(), fetchImpl = (...a) => fetch(...a), pause = 2000, answerMs = 120_000, answerBytes = 32 * 2 ** 20 }) {
  const agent = privateKeyToAccount(key), given = new Map(); // day -> the numbers this program signed: also those that aren't on chain yet
  let turn = Promise.resolve();

  const isUsed = async (nonce, block = "latest") => decodeFunctionResult({ abi: STATE, functionName: "authorizationState", data: await ask("eth_call", [{ to: TOKEN.address, data: encodeFunctionData({ abi: STATE, functionName: "authorizationState", args: [vault, nonce] }) }, block]) });
  // The lowest number of today that nobody used. Two programs with one key can pick the same one: then the token takes one of the two.
  async function number(state) {
    const day = Math.floor(state.now / DAY), mine = given.get(day) ?? new Set(); given.clear(); given.set(day, mine);
    for (let n = 0; n < state.rules.perDay; n++) if (!mine.has(n) && !(await isUsed(dayNonce(state.now, n), state.block))) return n;
    return no("used_up", `All ${state.rules.perDay} payments of today are used. The next ones start at midnight UTC.`);
  }
  async function sellers(list) {
    let a; try { const r = await fetchImpl(`${doctor}/api/v1/vault/list`, { signal: AbortSignal.timeout(15_000) }); a = await r.json(); } catch { a = null; }
    if (!Array.isArray(a?.sellers) || !a.known) no("no_list", "The seller list can't be read now.");
    if (!same(a.on_chain?.list, list)) no("other_list", "This vault follows another seller list than the one x402 Doctor gives.");
    return a.sellers;
  }
  // Signs one payment that X Layer says would go through now.
  async function make(option, max) {
    const value = BigInt(option.amount), state = await readVault(ask, vault, { code });
    if (!state) no("no_vault", "There is no vault at this address on X Layer.");
    if (!same(state.rules.agent, agent.address)) no("not_the_agent", "This key is not the key of the vault's agent.");
    if (!same(state.rules.token, TOKEN.address)) no("other_token", "This vault holds another token than USD₮0.");
    if (value > max) no("too_much", `The seller asks ${dollars(value)}, and ${dollars(max)} is the most for this call.`);
    if (value > state.rules.perPayment) no("too_much", `The seller asks ${dollars(value)}, and the vault pays ${dollars(state.rules.perPayment)} at a time at most.`);
    if (value > state.balance) no("empty", `The seller asks ${dollars(value)}, and the vault has ${dollars(state.balance)}.`);
    const seconds = Math.min(300, Math.max(30, Number(option.maxTimeoutSeconds) || 60)), left = DAY - (state.now % DAY);
    if (left < seconds) no("midnight", `It is almost midnight UTC, and the seller may take ${seconds} seconds: a number of today isn't good tomorrow. Try again in ${left} seconds.`);
    const row = (await sellers(state.rules.list)).find((s) => same(s.pay_to, option.payTo));
    if (!row) no("not_listed", `${getAddress(option.payTo)} is not on the seller list: the vault doesn't pay it.`);
    const n = await number(state);
    const p = await signed(state, agent, { to: getAddress(option.payTo), value, n, proof: row.proof, seconds });
    const said = await simulate(ask, { from: "0x000000000000000000000000000000000000dEaD", ...p.call });
    if (!said.through) no("refused", `X Layer would refuse this payment: ${said.said}`);
    given.get(Math.floor(state.now / DAY)).add(n);
    return { payload: p.payload, n, block: state.block };
  }
  // A used number says that a payment with it went out, not which one: another program with this key can have taken the same number. The
  // token writes down the number, and right after it who got how much. null: not found.
  async function whose({ authorization: a, block }) {
    const from = Number(BigInt(block)), last = Math.min(Number(BigInt((await ask("eth_getBlockByNumber", ["latest", false])).number)), from + 10 * LOGS);
    for (let b = from; b <= last; b += LOGS) {
      const [used] = await ask("eth_getLogs", [{ address: TOKEN.address, topics: [USED, pad(a.from), a.nonce], fromBlock: numberToHex(b), toBlock: numberToHex(Math.min(b + LOGS - 1, last)) }]);
      if (!used) continue;
      const logs = (await ask("eth_getTransactionReceipt", [used.transactionHash])).logs, move = logs[logs.findIndex((l) => BigInt(l.logIndex) === BigInt(used.logIndex)) + 1];
      if (!move || !same(move.address, TOKEN.address) || move.topics[0] !== MOVED || !same(move.topics[1], pad(a.from))) return null;
      return same(move.topics[2], pad(a.to)) && BigInt(move.data) === BigInt(a.value);
    }
    return null;
  }
  // true: this payment moved the money. false: it didn't, and can't any more. null: not known yet; it can still move until validBefore.
  async function landed(p) {
    const a = p.authorization;
    for (let i = 0; i < 3; i++) {
      if (i) await new Promise((r) => setTimeout(r, pause));
      const mine = await isUsed(a.nonce).then((used) => (used ? whose(p) : null)).catch(() => null);
      if (mine !== null) return mine;
    }
    try { const b = await ask("eth_getBlockByNumber", ["latest", false]); return Number(BigInt(b.timestamp)) >= Number(a.validBefore) && !(await isUsed(a.nonce, b.number)) ? false : null; } catch { return null; }
  }
  async function send(payment) {
    const { url, init } = payment.request;
    let response = null, error = null;
    try { response = await fetchImpl(url, { ...init, headers: { ...Object.fromEntries(new Headers(init.headers)), "payment-signature": payment.header }, redirect: "manual" }); } catch (e) { error = e; }
    let receipt = null; try { const h = response?.headers.get("payment-response"); receipt = h ? b64.read(h) : null; } catch { /* unreadable */ }
    // What was known already stays known: whether it was paid, and the transaction the seller gave.
    return { response, error, payment: { ...payment, paid: payment.paid ?? await landed(payment), transaction: /^0x[0-9a-fA-F]{64}$/.test(receipt?.transaction ?? "") ? receipt.transaction : payment.transaction ?? null } };
  }

  // Everything up to sending: { first, payment }, without a payment when the seller asked no money.
  async function prepare(url, init, max, through, afuel, direct = true) {
    if (typeof direct !== "boolean") no("no_way", "`direct` is true or false.");
    if (!direct && !through) no("no_way", "Not directly, and no other way was given: add { through: FIZZL_PAY }.");
    const most = typeof max === "bigint" ? max : units(max ?? no("no_max", "Say what this call may cost at most: { max: \"0.01\" }."));
    const u = new URL(url); if (u.protocol !== "https:" && !["127.0.0.1", "localhost"].includes(u.hostname)) no("no_https", "Only over https.");
    if (init.body != null && typeof init.body !== "string") no("body", "The body must be text: it is sent twice.");
    // An owner who linked an AFUEL wallet to the vault has free calls at x402 Doctor. Only there: these headers are worth something.
    const free = afuel && u.origin === new URL(doctor).origin ? await agentHeaders(agent, vault) : null;
    const first = await fetchImpl(url, { ...init, ...(free ? { headers: { ...Object.fromEntries(new Headers(init.headers)), ...free } } : {}), redirect: "manual" });
    if (first.status !== 402) return { first, payment: null };
    let asked = null, why = null;
    try { asked = await askedBy(first); } catch (e) { why = e; }
    if (why || !direct) {
      const method = String(init.method ?? "GET").toUpperCase();
      if (!through || !(asked ?? why).onBase || !["GET", "POST"].includes(method)) throw why && (direct || why.code !== "no_option") ? why : new NotPaid("no_option", "This seller can't be paid through Fizzl Pay: it takes no USDC on Base, or it is asked with another method than GET or POST.");
      try { return await prepare(`${through}?url=${encodeURIComponent(url)}&method=${method}`, { method: "POST", ...(init.body ? { body: init.body, headers: { "content-type": "application/json" } } : {}) }, most); } catch (e) {
        throw e.code === "no_option" ? new NotPaid("no_option", "Fizzl Pay takes no payment from X Layer for this endpoint: it must have passed the daily test on at least 7 days, at an address on Base that the test has known as long.") : e;
      }
    }
    const { required, option } = asked; first.body?.cancel().catch(() => {}); // what else the seller says now is for nobody
    const mine = turn.catch(() => {}).then(() => make(option, most)); turn = mine; const { n, block, payload } = await mine;
    // With an id of its own, where the seller keeps answers by one: then the same payment once more gets the answer that was lost.
    const id = required.extensions?.["payment-identifier"], extensions = id?.info ? { "payment-identifier": { ...id, info: { ...id.info, id: `vault_${randomUUID()}` } } } : null;
    const header = b64.write({ x402Version: 2, ...(required.resource ? { resource: required.resource } : {}), accepted: option, payload, ...(extensions ? { extensions } : {}) });
    return { first, payment: { n, block, signed: performance.now(), to: payload.authorization.to, value: BigInt(option.amount), authorization: payload.authorization, header, payload, option, request: { url, init } } };
  }
  async function pay(url, init = {}, { max, through, afuel, direct, sending } = {}) {
    const { first, payment } = await prepare(url, init, max, through, afuel, direct);
    if (payment) await sending?.(payment);
    return payment ? send(payment) : { response: first, error: null, payment: null };
  }
  /** Asks the seller and X Layer, signs, and sends nothing. The number it took is not given out again by this program. Leaves out `afuel`: that would use up a free call. */
  pay.look = (url, init = {}, { max, through, direct } = {}) => prepare(url, init, max, through, undefined, direct);
  /** The same payment once more, for when no answer came. It can't cost twice. A seller without payment ids can refuse it as already paid. */
  pay.again = (payment) => send(payment);
  // The whole answer, or as much of it as came and why it stopped. `cut`: asking once more can help. A seller that never stops talking is left.
  async function whole({ response, error, payment }) {
    if (!response) return { response, error, payment, cut: true };
    const parts = [], leave = (why) => { left ??= new Error(why); reader.cancel().catch(() => {}); };
    let reader = null, size = 0, left = null, cut = null;
    try { reader = response.body?.getReader() ?? null; } catch (e) { cut = e; }
    const clock = reader && setTimeout(() => leave(`the seller was not done after ${answerMs / 1000} seconds`), answerMs);
    try { while (reader && !left) { const { done, value } = await reader.read(); if (done) break; parts.push(value); if ((size += value.byteLength) > answerBytes) leave(`the answer is longer than ${answerBytes / 2 ** 20} MB`); } } catch (e) { cut = e; }
    clearTimeout(clock);
    // A Response of our own takes fewer statuses than a server can send, and no reason in words: after a payment nothing here may fail.
    const { status } = response, plain = status >= 200 && status <= 599, none = [204, 205, 304].includes(status), body = new Blob(parts);
    const answer = new Response(size && !none ? body : null, { status: plain ? status : 502, headers: new Headers([...response.headers]) });
    if (!plain) Object.defineProperty(answer, "status", { value: status });
    return { response: answer, error: left ?? cut, payment, cut: Boolean(cut) && !left };
  }
  /** pay, with the whole answer. When it didn't come, or not all of it, the same payment once more; and then it waits until it is known whether the
   *  money moved, for as long as the payment can still be used (five minutes at most). `sending(payment)` is told right before it goes out: from then on
   *  it can be paid, and a seller can take minutes to say anything. `sent(payment)` comes before the answer is read, and `waiting({ response, error, payment, seconds })` gets what there is before that wait. */
  pay.finish = async (url, init = {}, terms = {}) => {
    const first = await pay(url, init, terms); if (first.payment) await terms.sent?.(first.payment);
    let got = await whole(first);
    if (got.payment && got.cut) { // it can't be charged twice
      const more = await whole(await send(got.payment));
      // Half of what was paid for is worth more than "you paid already".
      got = !got.response || (more.response && !more.error && (more.response.ok || !got.response.ok)) ? more : { ...got, payment: more.payment };
    }
    let { response, error, payment } = got;
    // Not known yet: until it has run out, the next purchase could take the same number.
    if (payment?.paid === null) {
      // Counted from when it was signed: this computer's clock can differ from X Layer's.
      const a = payment.authorization, seconds = Math.ceil(Number(BigInt(a.validBefore) - BigInt(a.validAfter)) - 60 + 5 - (performance.now() - payment.signed) / 1000);
      if (seconds > 0) { await terms.waiting?.({ response, error, payment, seconds }); await new Promise((r) => setTimeout(r, seconds * (pause / 2))); }
      payment = { ...payment, paid: await landed(payment) };
    }
    return { response, error, payment };
  };
  /** Did this payment move the money? true, false (and it can't any more) or null (not known yet). */
  pay.landed = landed;
  pay.address = agent.address;
  return pay;
}
