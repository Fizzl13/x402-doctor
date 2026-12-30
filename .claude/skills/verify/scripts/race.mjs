// Random buyers against two or three processes on one store, with a facilitator that loses its words and a chain that takes
// each payment once: one payment, one answer. The store's own code runs too (answer-store.js), on a Redis in memory.
//
//   node race.mjs [folder with payment-retry.js and the files it uses] [seconds] [seed] [part of the store's calls that fail, 0 to 1]
//
// Default: this repository's lib, 20 seconds, no failing store. Everything runs on this machine, with throwaway keys and
// nothing paid. Checked in every scenario:
//   - an answer is only given for a payment that landed, and a payment gives one answer (over HTTP, a paid MCP tool or MPP);
//   - nobody is asked for a new payment in answer to one that had landed already (not checked with a failing store);
//   - an honest buyer (one id, one request, only retries) pays once (not checked with a failing store);
//   - (with a failing store, two answers for one payment are counted apart when a process never had the store's word on it:
//     no answer when it gave out a hold, or none of its tries to write down that it sends the payment. It then decides from
//     its own memory, see "What is not promised" in docs/SECURITY.md);
//   - a payment made before the request (Tempo: `strict`) gives one answer, whatever the store does, and never none for good;
//   - a buyer without an id, who only sends the same request with the same payment again, hears in the end how that ended;
//   - nobody stays stuck: once every payment has landed or expired, the same request and id get an answer.
// A wrong scenario prints its seed and what happened; the seed runs it again. Timing plays a part, so a few tries may be needed.
import { AsyncLocalStorage } from "node:async_hooks";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

// In older versions every lock made so far slows down all others (AsyncLocalStorage), until each store here seems late.
if (Number(process.versions.node.split(".")[0]) < 24) throw new Error("race.mjs: run this with Node 24 or later");

const lib = path.resolve(process.argv[2] || fileURLToPath(new URL("../../../../lib", import.meta.url)));
const seconds = Number(process.argv[3] || 20), start = Number(process.argv[4] || Date.now() % 1e9), storeFails = Number(process.argv[5] || 0);
const load = (file) => import(pathToFileURL(path.join(lib, file)));
const { createPaymentRetry, paymentIdentifierExtension } = await load("payment-retry.js");
const { createRail } = await load("payment-rail.js");
const { redisAnswerStore } = await load("answer-store.js");
const { createPaymentLock, keyOf } = await load("payment-lock.js");
const from = createRequire(path.join(lib, "x.js")); // the packages the code itself uses
const express = from("express");
const { privateKeyToAccount, generatePrivateKey } = from("viem/accounts");
const { x402ResourceServer, paymentMiddleware } = from("@x402/express");
const { ExactEvmScheme } = from("@x402/evm/exact/server");
const { ExactEvmScheme: ExactEvmClient } = from("@x402/evm/exact/client");
const { x402Client } = from("@x402/core/client");
const { appendPaymentIdentifierToExtensions } = from("@x402/extensions/payment-identifier");

const BASE = "eip155:8453", PAY_TO = "0x1111111111111111111111111111111111111111";
const IDS = ["pay_aaaaaaaaaaaaaaaa", "pay_bbbbbbbbbbbbbbbb"];
const SETTLE_MS = 1000; // how long a process that stopped counts as still settling
const AGAIN_MS = [3, 8, 20]; // when a process tries again to write down which payment it sends
const LATE_MS = 40; // how long the lock waits for the store; with a failing store some answers come later than that
const taking = new AsyncLocalStorage(); // one call of the lock's take: { heard } whether the store said something
const TRIES = storeFails ? 400 : 40; // at the end: how often the same request may be sent before its buyer counts as stuck
const ENDED = ["payment_landed", "request_mismatch"]; // refusals that are a last word
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const accounts = Array.from({ length: 12 }, () => privateKeyToAccount(generatePrivateKey()));
const describe = createRail().describe;
const seen = {}; // what came by, over all scenarios
const count = (what) => { seen[what] = (seen[what] || 0) + 1; };
function randomFrom(a) { return () => { a |= 0; a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }

async function scenario(seed) {
  const random = randomFrom(seed), pick = (list) => list[Math.floor(random() * list.length)], lag = () => wait(random() * 6);
  const nonceOf = (p) => p.payload.authorization.nonce;
  const txOf = (nonce) => `0x${nonce.slice(2)}`;

  // The chain: a payment lands once, or expires.
  const landed = new Set(), expired = new Set();
  const landsLater = (nonce) => setTimeout(() => { if (!expired.has(nonce)) landed.add(nonce); }, random() * 40);
  async function expire(nonces) { for (const n of nonces) if (!landed.has(n)) { await wait(45); if (!landed.has(n)) expired.add(n); } }

  // The Redis all processes share, behind the store's own code. A call fails before Redis did it or after, or is done late.
  const kept = new Map();
  const there = (k) => { const e = kept.get(k); return e && e.until > Date.now() ? e.v : null; };
  const set = (k, v, seconds) => { kept.set(k, { v, until: Date.now() + seconds * 1000 }); return "OK"; };
  const redis = (did) => async (...args) => {
    const how = storeFails && random() < storeFails ? pick(["down", "reset", "slow", "slow to answer"]) : "";
    await lag();
    if (how === "down") throw new Error(how);
    if (how === "slow") await wait(LATE_MS * (0.5 + 2 * random()));
    const out = did(...args);
    if (how === "slow to answer") await wait(LATE_MS * (0.5 + 2 * random()));
    await lag();
    if (how === "reset") throw new Error(how);
    return out;
  };
  const connect = () => {
    const on = {};
    return {
      on: (e, f) => { on[e] = f; }, connect: async () => on.ready(), unref() {},
      get: redis(there),
      set: redis((k, v, { EX, NX }) => (NX && there(k) !== null ? null : set(k, v, EX))),
      del: redis((k) => Number(kept.delete(k))),
      incrBy: async () => 0, expire: async () => 1,
      eval: redis((_, { keys: [k], arguments: [was, next, seconds] }) => { if (there(k) !== was) return 0; if (next) set(k, next, Number(seconds)); else kept.delete(k); return 1; }),
    };
  };

  // The facilitator: settles, says no, or loses its words before or after the payment landed.
  const again = new Set(); // these it calls settled as often as it is asked, once it settled them
  const lost = new Set(); // these land the first time, and nobody hears it
  const broadcast = new Set(); // sent by it and answered "pending": it says "settled" once when that is asked again
  const facilitator = {
    getSupported: async () => ({ kinds: [{ x402Version: 2, scheme: "exact", network: BASE }], extensions: [], signers: {} }),
    async verify(p) { // it may refuse one that landed or ran out, in words of its own
      await lag();
      const gone = landed.has(nonceOf(p)) || expired.has(nonceOf(p));
      if (gone && random() < 0.3) return { isValid: false, invalidReason: pick(["invalid_exact_evm_nonce_already_used", "insufficient_funds", "invalid_exact_evm_payload_authorization_valid_before"]), payer: p.payload.authorization.from };
      return { isValid: true, payer: p.payload.authorization.from };
    },
    async settle(p) {
      const n = nonceOf(p);
      const yes = () => ({ success: true, transaction: txOf(n), network: BASE, payer: p.payload.authorization.from });
      const no = (errorReason, transaction = "") => ({ success: false, errorReason, transaction, network: BASE });
      await lag();
      if (again.has(n)) {
        if (!landed.has(n) && random() < 0.4) return no("unexpected_settle_error");
        landed.add(n);
        await (random() < 0.12 ? wait(SETTLE_MS * (1.1 + random())) : lag());
        return yes();
      }
      if (lost.has(n) && !landed.has(n)) { landed.add(n); await lag(); if (random() < 0.5) throw new Error("timed out"); return no(pick(["settlement_pending", "invalid_exact_evm_transaction_failed", "duplicate_settlement", null]), txOf(n)); }
      if (broadcast.has(n)) { if (!landed.has(n)) return no("settlement_pending", txOf(n)); broadcast.delete(n); return yes(); }
      if (landed.has(n) && random() < 0.3) return yes(); // asked again, it finds the transaction and calls it settled once more
      if (landed.has(n)) return no(pick(["invalid_exact_evm_nonce_already_used", "invalid_exact_evm_transaction_failed"]));
      if (expired.has(n)) return no("invalid_exact_evm_payload_authorization_valid_before");
      const x = random();
      if (x < 0.4) { landed.add(n); await lag(); return yes(); }
      if (x < 0.48) { broadcast.add(n); landsLater(n); return no("settlement_pending", txOf(n)); }
      if (x < 0.55) { landed.add(n); await lag(); throw new Error("timed out"); } // landed, and nobody hears it
      if (x < 0.7) { landsLater(n); throw new Error("timed out"); }
      if (x < 0.72) { landed.add(n); await wait(SETTLE_MS * (1.1 + random())); return yes(); } // slower than a hold lasts that nobody renews
      if (x < 0.8) { landed.add(n); await wait(30 + random() * 60); if (random() < 0.5) throw new Error("timed out"); return yes(); } // slow
      if (x < 0.9) throw new Error("timed out"); // never sent
      return no(pick(["insufficient_funds", "unexpected_settle_error", null]));
    },
  };
  // What the chain says, as payment-rail.js would; one time in ten it can't be read.
  const rail = {
    describe,
    async outcome(payment) {
      await lag();
      if (random() < 0.1) return { state: "unknown" };
      const is = (set) => [...set].find((n) => n.toLowerCase() === payment.nonce);
      if (is(landed)) return { state: "landed", tx: txOf(is(landed)) };
      return is(expired) ? { state: "never" } : { state: "open", until: payment.validBefore };
    },
  };

  // Answers: what each was made for, and which ones a buyer got.
  let made = 0;
  const madeFor = new Map(), given = new Map(); // answer -> nonce; nonce -> Map(answer -> how)
  const make = (p) => { made += 1; madeFor.set(made, nonceOf(p)); return made; };
  const give = (answer, how) => { const n = madeFor.get(answer); if (!given.has(n)) given.set(n, new Map()); given.get(n).set(answer, how); };

  const payments = []; // what the buyer signed
  const alone = new Set(); // payments that a process held or sent without the store's word
  const askedAgain = []; // answers that ask for a new payment, to one that had landed before it was sent
  async function boot() {
    const server = new x402ResourceServer(facilitator).register(BASE, new ExactEvmScheme());
    const store = redisAnswerStore("redis://127.0.0.1:1", { connect, log: { warn() {} } });
    const asked = createPaymentLock({ store: Object.create(store, { claim: { value: async (...args) => {
      const there = await store.claim(...args), call = taking.getStore();
      if (call && !call.late) call.heard = true;
      return there;
    } } }), storeMs: SETTLE_MS, ...(storeFails ? { waitMs: LATE_MS } : {}), againMs: [1, 2, 4, 8].map((n) => n * LATE_MS), log: { warn() {} } });
    const lock = { ...asked, take: (key, options) => {
      const call = { heard: false, late: false };
      return taking.run(call, async () => { const hold = await asked.take(key, options); call.late = true; if (!hold.refused && !call.heard) alone.add(key); return hold; });
    } };
    const failed = new Map(); // a payment's key -> how often in a row it could not be written down that it is sent
    const written = (how) => async (key, ...rest) => {
      const sent = key.startsWith("sent-payment ");
      try { const there = await store[how](key, ...rest); if (sent) failed.delete(key); return there; } catch (err) {
        if (sent && failed.set(key, (failed.get(key) ?? 0) + 1).get(key) > AGAIN_MS.length) for (const p of payments) if (key.toLowerCase().includes(nonceOf(p).toLowerCase())) alone.add(keyOf(p));
        throw err;
      }
    };
    const noted = Object.create(store, { claim: { value: written("claim") }, put: { value: written("put") } });
    const retry = createPaymentRetry({ rail, store: noted, lock, settleMs: SETTLE_MS, now: Date.now, shareAgainMs: AGAIN_MS, service: "race", onLanded() {}, log: { warn() {}, error() {} } });
    retry.attach(server);
    const app = express();
    app.use(retry.middleware);
    app.use(paymentMiddleware({ "GET /s/:p": { accepts: [{ scheme: "exact", price: "$0.01", network: BASE, payTo: PAY_TO }], description: "t", mimeType: "application/json", extensions: { ...paymentIdentifierExtension } } }, server));
    app.get("/s/:p", async (req, res) => {
      const p = JSON.parse(Buffer.from(req.get("payment-signature"), "base64").toString());
      await lag();
      if (random() < 0.12) return res.status(502).json({ error: "no" });
      res.json({ n: make(p) });
    });
    const http = await new Promise((ok) => { const h = app.listen(0, "127.0.0.1", () => ok(h)); });
    return { http, server, retry, lock, base: `http://127.0.0.1:${http.address().port}` };
  }
  const processes = [await boot(), await boot()], all = [...processes];
  const challenge = JSON.parse(Buffer.from((await fetch(`${processes[0].base}/s/a`)).headers.get("payment-required"), "base64").toString());

  // The buyer: signs payments and sends them, with an id or without, over three ways.
  const buyer = pick(accounts), trace = [];
  const sign = async () => { const p = await new x402Client().register(BASE, new ExactEvmClient(buyer)).createPaymentPayload(challenge); payments.push(p); return p; };
  const withId = (p, id) => { const q = structuredClone(p); q.extensions = structuredClone(challenge.extensions); if (id) appendPaymentIdentifierToExtensions(q.extensions, id); return q; };
  const note = (proc, how, p, id, what) => trace.push(`process ${all.indexOf(proc)} ${how} payment ${payments.indexOf(p)} id ${id ? id[4] : "none"}: ${what}`);
  async function http(proc, p, id, where) {
    const gaveUp = new AbortController(), paid = landed.has(nonceOf(p));
    if (random() < 0.15) setTimeout(() => gaveUp.abort(), random() * 25);
    try {
      const res = await fetch(`${proc.base}/s/${where}`, { headers: { "payment-signature": Buffer.from(JSON.stringify(withId(p, id))).toString("base64") }, signal: gaveUp.signal });
      const body = await res.json().catch(() => ({}));
      if (res.status === 200) give(body.n, "http");
      if (paid && res.headers.get("payment-required")) askedAgain.push(`payment ${payments.indexOf(p)} over HTTP`);
      note(proc, `/s/${where}`, p, id, `${res.status} ${body.n ?? body.code ?? ""}`);
      count(`http ${res.status} ${body.code ?? ""}`.trim());
      return { status: res.status, ...body };
    } catch { note(proc, `/s/${where}`, p, id, "hung up"); count("hung up"); return { status: 0 }; }
  }
  async function tool(proc, p, id) { // a paid MCP tool: it settles by itself, and answers only when that worked
    const answer = make(p), q = withId(p, id), paid = landed.has(nonceOf(p));
    const { success, errorReason } = await proc.server.settlePayment(q, q.accepted).catch(({ errorReason }) => ({ success: false, errorReason }));
    if (success) give(answer, "tool");
    else if (paid && !(await proc.retry.refusalOf(q, { why: errorReason ?? "", sent: true }))) askedAgain.push(`payment ${payments.indexOf(p)} by a tool`);
    note(proc, "tool", p, id, success ? answer : "no"); count(`tool ${success}`);
  }
  async function mpp(proc, p) { // over MPP: past the x402 server, so it says so with noteSent
    const answer = make(p), paid = landed.has(nonceOf(p)), payment = { payload: p.payload }, hold = await proc.retry.noteSent(payment, p.accepted);
    const said = hold.refused ? { errorReason: `payment_${hold.refused === "used" ? "already_used" : "in_use"}` } : await facilitator.settle(p).catch(() => null);
    const success = Boolean(said?.success);
    if (!hold.refused) await hold.done(success, said?.errorReason);
    if (success) give(answer, "mpp");
    else if (paid && !(await proc.retry.refusalOf(payment, { why: said?.errorReason, sent: !hold.refused }))) askedAgain.push(`payment ${payments.indexOf(p)} over MPP`);
    note(proc, "mpp", p, null, success ? answer : "no"); count(`mpp ${success}`);
  }

  // Over MPP's tempo method: the payment is on the chain already, so only the lock keeps it to one answer.
  const early = `tempo 1 0x${seed}`;
  let answers = 0;
  async function tempo(proc) {
    const hold = await proc.lock.take(early, { strict: true });
    if (hold.refused) return hold.refused;
    await (random() < 0.05 ? wait(SETTLE_MS * 1.2) : lag());
    if (random() < 0.15) { hold.done(false); return "no answer made"; }
    if (!(await hold.done(true))) return "not written down";
    answers += 1;
    return "answer";
  }

  await sign(); await sign();
  const honest = random() < 0.4, jobs = [];
  for (let i = 0; i < 3 + random() * 8; i++) {
    const proc = pick(processes), x = random();
    if (honest && x > 0.8) { await expire(payments.map(nonceOf)); await sign(); }
    else if (honest) { if (random() < 0.3 && payments.length < 5) await sign(); jobs.push(http(proc, random() < 0.6 ? payments.at(-1) : pick(payments), IDS[0], "a")); }
    else if (x < 0.62) jobs.push(http(proc, pick(payments), random() < 0.8 ? IDS[0] : pick([IDS[1], null]), random() < 0.85 ? "a" : "b"));
    else if (x < 0.76) jobs.push(tool(proc, pick(payments), pick([IDS[0], IDS[0], IDS[1], null])));
    else if (x < 0.82) jobs.push(mpp(proc, pick(payments)));
    else if (x < 0.9 && payments.length < 6) await sign();
    else if (x < 0.95) await expire(payments.map(nonceOf).filter(() => random() < 0.5));
    else { const next = await boot(); all.push(next); processes[Math.floor(random() * 2)] = next; } // a new version; the old one finishes what it does
    if (random() < 0.55) await Promise.allSettled(jobs); else await lag();
    if (random() < 0.3) for (const p of processes) p.retry.forgetLooks();
  }
  // One that lands without a word, and that comes again without an id, over any way and at every process.
  const unheard = await sign();
  lost.add(nonceOf(unheard));
  jobs.push(...Array.from({ length: 8 }, async () => { await wait(random() * 60); const x = random(); await (x < 0.6 ? http(pick(processes), unheard, null, "a") : (x < 0.8 ? tool : mpp)(pick(processes), unheard, null)); }));
  // A buyer without an id, who only sends the same request with the same payment again.
  const bare = await sign();
  jobs.push(...Array.from({ length: 5 }, async () => { await wait(random() * 80); if (random() < 0.3) for (const p of processes) p.retry.forgetLooks(); await http(pick(processes), bare, null, "a"); }));
  // One payment, sent again and again at every process, mostly right after each other.
  const often = await sign(), slowly = random() < 0.2;
  again.add(nonceOf(often));
  jobs.push(...Array.from({ length: 8 }, async () => { await wait(random() * (slowly ? 2 * SETTLE_MS : 25)); await (random() < 0.8 ? tool : mpp)(pick(processes), often, null); }));
  jobs.push(...Array.from({ length: 6 }, async () => { await wait(random() * (slowly ? 2 * SETTLE_MS : 60)); count(`tempo ${await tempo(pick(processes))}`); }));
  await Promise.allSettled(jobs);
  await wait(120);

  // At rest: nothing can land any more, and the same request with the same id gets an answer.
  for (const n of payments.map(nonceOf)) if (!landed.has(n)) expired.add(n);
  let last;
  for (let i = 0; i < TRIES; i++) {
    for (const p of processes) p.retry.forgetLooks();
    last = await http(pick(processes), await sign(), IDS[0], "a");
    if (last.status === 200 || ENDED.includes(last.code)) break;
    await expire(payments.map(nonceOf));
  }
  // That buyer hears how it ended: the answer, that it is used (then an answer left, or its buyer hung up), that it landed without
  // one, or new terms, when it never landed.
  let end;
  for (let i = 0; i < TRIES; i++) {
    for (const p of processes) p.retry.forgetLooks();
    end = await http(pick(processes), bare, null, "a");
    if ([200, 402].includes(end.status) || ["payment_already_used", "payment_landed"].includes(end.code)) break;
    await wait(20);
  }
  const bareLanded = landed.has(nonceOf(bare)), answered = given.has(nonceOf(bare));
  const bareStuck = ![200, 402].includes(end.status) && !["payment_already_used", "payment_landed"].includes(end.code);
  count(`without an id, in the end: ${bareLanded ? "landed" : "never landed"}, ${answered ? "answered" : "no answer"}, ${end.status} ${end.code ?? ""}`.trim());
  const hungUp = trace.some((line) => line.includes(` payment ${payments.indexOf(bare)} id none: hung up`));
  const bad = [], till = Date.now() + (storeFails ? 12 : 3) * SETTLE_MS; // each answer that couldn't be written down costs a hold's time
  while (!answers && Date.now() < till) { await tempo(pick(processes)); await wait(20); }
  if (answers !== 1) bad.push(`a payment that was made before gave ${answers} answers`);
  await wait(3 * LATE_MS); // what the store still does late
  if (answers === 1 && (await tempo(processes[0])) === "answer") bad.push("a payment that was made before gave another answer later");
  if (bareStuck && (!storeFails || bareLanded === answered)) bad.push(`stuck without an id: ${JSON.stringify(end)}`);
  if (bareLanded && !answered && !hungUp && end.code !== "payment_landed" && !storeFails) bad.push("a payment without an id landed, and its buyer never got an answer, nor heard that it landed");
  if (last.status !== 200 && !ENDED.includes(last.code)) bad.push(`stuck: ${JSON.stringify(last)}`);
  if (honest) { count("honest buyers"); if (last.status !== 200) count("honest buyers whose payment landed without an answer to give"); }
  const times = [...landed].filter((n) => !again.has(n) && !lost.has(n) && n !== nonceOf(bare)).length;
  if (honest && !storeFails && times > 1) bad.push(`an honest buyer with one id paid ${times} times`);
  for (const [nonce, answers] of given) {
    const n = payments.findIndex((p) => nonceOf(p) === nonce);
    if (answers.size > 1 && alone.has(keyOf(payments[n]))) count("two answers, one without the store's word");
    else if (answers.size > 1) bad.push(`payment ${n} gave ${answers.size} answers: ${JSON.stringify([...answers])}`);
    if (!landed.has(nonce)) bad.push("an answer for a payment that never landed");
  }
  if (!storeFails) for (const what of askedAgain) bad.push(`a new payment asked for after ${what}, which had landed`);
  else for (const _ of askedAgain) count("a new payment asked for after one that landed");
  for (const p of all) { p.http.closeAllConnections(); p.http.close(); }
  return { bad, trace, honest };
}

const end = Date.now() + seconds * 1000, kinds = {};
let seed = start, runs = 0, wrong = 0;
await Promise.all(Array.from({ length: 12 }, async () => {
  while (Date.now() < end) {
    const mine = seed++;
    const { bad, trace, honest } = await scenario(mine).catch((e) => ({ bad: [`crash ${e.stack}`], trace: [] }));
    runs++;
    if (!bad.length) continue;
    wrong++;
    for (const b of bad) { const kind = b.replace(/\d+/g, "#").slice(0, 60); kinds[kind] = (kinds[kind] || 0) + 1; }
    if (wrong <= 3) console.log(`seed ${mine}${honest ? " (honest buyer)" : ""}\n  ${bad.join("\n  ")}\n    ${trace.join("\n    ")}`);
  }
}));
console.log(`${runs} scenarios from seed ${start}, ${wrong} wrong`, JSON.stringify(kinds), JSON.stringify(seen));
process.exit(wrong || !runs ? 1 : 0);
