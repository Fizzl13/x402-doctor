// A chain that takes back its last blocks: is a payment id ever called free while its payment still lands? And does the second
// look at a payment in those last blocks (paid_provisional) ever say something else than what the chain ends up with?
//
//   node reorg.mjs [folder with payment-rail.js] [seconds] [seed]      default: this repository's lib, 15 seconds
//
// Each round is one payment. A cancellation, another transfer or the payment itself uses its authorization; often the chain
// takes that block back within the margin (60 s), and then the payment may land (again). payment-rail.js is asked again and
// again until it says "never" (the id is free) or "landed"; after a landed one that is still provisional it goes on when the
// margin has passed, as payment-retry.js does, until it says "never" (vanished) or paid (confirmed). freedThenLanded,
// vanishedThenLanded, confirmedThenGone and undecided must be 0. Nothing leaves this machine: the node is played here.
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const lib = path.resolve(process.argv[2] || fileURLToPath(new URL("../../../../lib", import.meta.url)));
const seconds = Number(process.argv[3] || 15);
let seed = Number(process.argv[4] || Date.now() % 1e9);
const { createRail } = await import(pathToFileURL(path.join(lib, "payment-rail.js")));

const USED = "0x98de503528ee59b575ef0c0a2576a82497bfc029a5685b209e9ec333479b10a5"; // AuthorizationUsed(address,bytes32)
const CANCELED = "0x1cdd46ff242716cdaa72d159d339a485b3438398348d68f09d7c8c0a59353d81"; // AuthorizationCanceled(address,bytes32)
const TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const hex = (n) => `0x${n.toString(16)}`, word = (h) => `0x${h.slice(2).padStart(64, "0")}`;
const PAYER = `0x${"a1".repeat(20)}`, SELLER = `0x${"b2".repeat(20)}`, OTHER = `0x${"c3".repeat(20)}`;
const USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913", NONCE = `0x${"07".repeat(32)}`;
const started = seed;
const random = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
const upTo = (n) => Math.floor(random() * n);

const SENT = 1_800_000_000, FIRST_BLOCK = SENT - 10_000, VALID_BEFORE = SENT + 300, MARGIN = 60; // a block every 2 s
const count = { rounds: 0, free: 0, held: 0, landed: 0, freedThenLanded: 0, vanished: 0, vanishedThenLanded: 0, confirmed: 0, confirmedThenGone: 0, undecided: 0 };
const end = Date.now() + seconds * 1000;
while (Date.now() < end) {
  count.rounds++;
  const x = random();
  const kind = x < 0.35 ? "cancel" : x < 0.55 ? "other" : x < 0.85 ? "paid" : null; // what uses the authorization first, if anything
  const at = SENT + upTo(280);
  const takenBack = kind && random() < 0.7 ? at + upTo(MARGIN) : null;
  const landsAt = takenBack !== null && random() < 0.8 ? takenBack + 1 + upTo(Math.max(1, VALID_BEFORE - takenBack - 1)) : null;
  const lands = landsAt !== null && landsAt < VALID_BEFORE;
  const stays = lands || (kind === "paid" && takenBack === null); // what the chain ends up with
  let t = SENT; // the time on the chain, and on this service's clock
  const chain = () => {
    if (lands && t >= landsAt) return { kind: "paid", at: landsAt };
    return kind && t >= at && !(takenBack !== null && t >= takenBack) ? { kind, at } : null;
  };
  const node = async (_url, { body }) => {
    const { method, params } = JSON.parse(body), ok = (result) => new Response(JSON.stringify({ result }));
    const head = Math.floor((t - FIRST_BLOCK) / 2), now = chain();
    const events = !now ? [] : [
      { topics: [now.kind === "cancel" ? CANCELED : USED, word(PAYER), NONCE], data: "0x" },
      ...(now.kind === "cancel" ? [] : [{ topics: [TRANSFER, word(PAYER), word(now.kind === "paid" ? SELLER : OTHER)], data: word(hex(10_000)) }]),
    ].map((log, i) => ({ ...log, address: USDC, logIndex: hex(i), transactionHash: NONCE, blockNumber: hex(Math.floor((now.at - FIRST_BLOCK) / 2)) }));
    if (method === "eth_getBlockByNumber") { const n = params[0] === "latest" ? head : Number(params[0]); return ok({ number: hex(n), timestamp: hex(FIRST_BLOCK + n * 2) }); }
    if (method === "eth_call") return ok(word(now ? "0x1" : "0x0")); // authorizationState
    if (method === "eth_getLogs") return ok(events.filter((l) => params[0].topics[0].includes(l.topics[0])));
    return ok({ status: "0x1", logs: events }); // eth_getTransactionReceipt
  };
  const rail = createRail({ rpcs: { x: ["https://node.invalid"] }, now: () => t * 1000, maxPerMinute: 1e9, maxPerPayer: 1e9, log: { warn() {} }, fetchImpl: node });
  const payment = { network: "x", asset: USDC, from: PAYER, to: SELLER, value: "10000", nonce: NONCE, validBefore: VALID_BEFORE };
  let provisional = false, over = false;
  for (t = SENT + 1; !over && t < VALID_BEFORE + 180; t += 3 + upTo(25)) {
    const { state, check } = await rail.outcome(payment, SENT * 1000);
    if (state === "open") count.held++;
    if (state === "never") {
      over = true;
      if (provisional) { count.vanished++; if (stays) count.vanishedThenLanded++; }
      else { count.free++; if (lands && landsAt >= t) count.freedThenLanded++; }
    }
    if (state === "landed") {
      if (!provisional) count.landed++;
      over = check.verdict === "paid";
      if (over) { count.confirmed++; if (!stays) count.confirmedThenGone++; }
      else if (!provisional) { provisional = true; t += check.margin_seconds - check.observed_seconds + 6; }
    }
  }
  if (!over) count.undecided++;
}
console.log(`seed ${started}`, JSON.stringify(count));
// All kinds must have come by, or the run proves nothing.
const { free, held, landed, vanished, confirmed } = count;
process.exit(count.freedThenLanded || count.vanishedThenLanded || count.confirmedThenGone || count.undecided || ![free, held, landed, vanished, confirmed].every(Boolean) ? 1 : 0);
