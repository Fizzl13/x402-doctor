// A live service, without paying: does it refuse one payment id for two different requests (409 request_mismatch)?
//
//   node live-refusal.mjs <url of a paid GET route on Base> <the same route with other input>
//
// Four requests at the same moment, two for each URL, with one fresh id and one payment whose signature is all zeros and
// whose payer is a burn address: no facilitator can settle it, so nothing can be paid. One request at a time may work for an
// id, so the other URL is refused before its payment is looked at. Behind a proxy: NODE_USE_ENV_PROXY=1.
import { randomBytes } from "node:crypto";

const urls = process.argv.slice(2);
if (urls.length !== 2) { console.log("node live-refusal.mjs <url> <the same route with other input>"); process.exit(2); }
const unpaid = await fetch(urls[0], { signal: AbortSignal.timeout(20_000) });
const asks = unpaid.headers.get("payment-required");
if (!asks) { console.log(`no 402 with PAYMENT-REQUIRED here: ${unpaid.status}`); process.exit(1); }
const accepted = JSON.parse(Buffer.from(asks, "base64")).accepts.find((a) => a.network === "eip155:8453" && a.scheme === "exact");
if (!accepted) { console.log("this route takes no payment on Base"); process.exit(1); }
const payment = {
  x402Version: 2, accepted,
  payload: {
    signature: `0x${"00".repeat(65)}`,
    authorization: { from: "0x000000000000000000000000000000000000dEaD", to: accepted.payTo, value: String(accepted.amount), validAfter: "0", validBefore: String(Math.floor(Date.now() / 1000) + 60), nonce: `0x${"00".repeat(32)}` },
  },
  extensions: { "payment-identifier": { info: { required: false, id: `pay_${randomBytes(12).toString("hex")}` } } },
};
const headers = { "payment-signature": Buffer.from(JSON.stringify(payment)).toString("base64") };
const answers = await Promise.all([...urls, ...urls].map(async (url) => {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(30_000) }), body = await res.text();
  return { status: res.status, mismatch: res.status === 409 && body.includes("request_mismatch") };
}));
console.log(answers.map((a) => `${a.status}${a.mismatch ? " request_mismatch" : ""}`).join(" | "));
const refused = answers.some((a) => a.mismatch), none = answers.every((a) => a.status >= 400);
console.log(!none ? "WRONG: an answer was given for a payment that can't exist" : refused ? "good: one id, one request" : "not seen: the requests may not have overlapped; run it again");
process.exit(refused && none ? 0 : 1);
