// One payment out of a vault, from the command line:
//   VAULT_AGENT_KEY=0x… node scripts/pay.mjs <vault> <url> --max 0.01 [--method POST] [--body '{"q":"…"}'] [--fizzl-pay [--not-direct]] [--afuel] [--dry-run]
// --afuel: first the free calls at x402 Doctor of the AFUEL wallet that is linked to the vault. Not with --dry-run: that shows what the call costs without them.
// --fizzl-pay: a seller that takes only USDC on Base is paid through Fizzl Pay (agent.mjs). With --not-direct a seller that also takes USD₮0 on
// X Layer is too: for one whose facilitator refuses the signature of a vault.
// --dry-run asks the seller and X Layer and signs, but sends nothing. The key is the agent's: it can pay listed sellers and nothing else.
// Ends with 0 when the seller answered well and the money moved (or none was asked), with 1 otherwise.
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { FIZZL_PAY, NotPaid, vaultPayer } from "../agent.mjs";
import { dollars, isAddress } from "../wallet.mjs";
import { fail, line } from "./chain.mjs";

const { values: o, positionals: [vault, url] } = parseArgs({ allowPositionals: true, options: { max: { type: "string" }, method: { type: "string" }, body: { type: "string" }, "dry-run": { type: "boolean" }, "fizzl-pay": { type: "boolean" }, "not-direct": { type: "boolean" }, afuel: { type: "boolean" } } });
if (!isAddress(vault ?? "") || !URL.canParse(url ?? "") || !o.max) fail("node scripts/pay.mjs <vault> <url> --max 0.01 [--method POST] [--body '…'] [--fizzl-pay [--not-direct]] [--afuel] [--dry-run]");
const key = String(process.env.VAULT_AGENT_KEY ?? "").trim().replace(/^(0x)?/, "0x");
if (!/^0x[0-9a-fA-F]{64}$/.test(key)) fail("VAULT_AGENT_KEY is not set, or not 64 hex characters");
const { xlayer } = JSON.parse(readFileSync(new URL("../deployments.json", import.meta.url), "utf8"));
const pay = vaultPayer({ vault, key, code: xlayer.code });
const init = { method: o.method ?? (o.body ? "POST" : "GET"), ...(o.body ? { body: o.body, headers: { "content-type": "application/json" } } : {}) };
const terms = { max: o.max, ...(o["fizzl-pay"] ? { through: FIZZL_PAY } : {}), ...(o["not-direct"] ? { direct: false } : {}), ...(o.afuel ? { afuel: true } : {}) };
const what = (p) => `${dollars(p.value)} to ${p.to}, payment ${p.n + 1} of today`;
try {
  if (o["dry-run"]) {
    const { first, payment } = await pay.look(url, init, terms);
    const by = payment && payment.request.url !== url ? " (Fizzl Pay, for the seller)" : "";
    console.log(line(payment ? `X Layer would let this through: ${what(payment)}${by}. Nothing was sent to the seller.` : first.ok ? `the seller asked no money (HTTP ${first.status})` : `refused before any payment, HTTP ${first.status}: ${(await first.text()).slice(0, 400)}`));
    process.exitCode = payment || first.ok ? 0 : 1;
  } else {
    let { response, error, payment } = await pay(url, init, terms);
    // No answer: the same payment once more. It can't be charged twice.
    if (payment && !response) ({ response, error, payment } = await pay.again(payment));
    // Not known yet: until it has run out, the next purchase could take the same number.
    if (payment?.paid === null) {
      const wait = Number(payment.authorization.validBefore) - Math.floor(Date.now() / 1000) + 5;
      if (wait > 0) await new Promise((r) => setTimeout(r, wait * 1000));
      payment = { ...payment, paid: await pay.landed(payment) };
    }
    if (payment) console.log(line(`${{ true: "paid", false: "not paid, and it can't be any more", null: "not known if it was paid" }[payment.paid]}: ${what(payment)}${payment.request.url === url ? "" : " (Fizzl Pay, for the seller)"}${payment.transaction ? ` https://www.oklink.com/x-layer/tx/${payment.transaction}` : ""}`));
    console.log(line(response ? `HTTP ${response.status}: ${(await response.text()).slice(0, 400)}` : `no answer: ${error?.message}`));
    process.exitCode = response?.ok && payment?.paid !== false && payment?.paid !== null ? 0 : 1;
  }
} catch (e) { fail(e instanceof NotPaid ? `not paid (${e.code}): ${e.message}` : e.message); }
