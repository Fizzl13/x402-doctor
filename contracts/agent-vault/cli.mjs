// What an agent runs to buy with a vault: one file, no install. Served as https://x402-doctor.fizzl.eu/vault-agent.mjs (npm run build puts
// this, agent.mjs and what they use in that one file). Needs Node 20 or newer, and the agent's file that the page /vault saved.
//
//   node vault-agent.mjs agent-key.json                          what is in the vault, what is left of today, and which sellers it may pay
//   node vault-agent.mjs agent-key.json https://… --max 0.01     buys: the answer goes to stdout, what was paid to stderr
//
// Or in code: import { vaultPayer, openAgentFile } from "./vault-agent.mjs".
import { closeSync, openSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { FIZZL_PAY, NotPaid, vaultPayer } from "./agent.mjs";
import { dollars, isAddress, readVault, rpc, today } from "./wallet.mjs";

export { FIZZL_PAY, NotPaid, vaultPayer, readVault, rpc, today, dollars };
const DOCTOR = "https://x402-doctor.fizzl.eu";
const HELP = `node vault-agent.mjs <the agent's key file>                       the vault, what is left of today, and the sellers it may pay
node vault-agent.mjs <the agent's key file> <url> [--max 0.01]    buy from this x402 address
  --max 0.01       the most this call may cost; without it, what the vault allows for one payment
  --method POST    --body '{"q":"…"}'
  --out file       write the answer to a new file
  --direct-only    pay only sellers that take USD₮0 on X Layer. Otherwise one that only takes USDC on Base is paid through Fizzl Pay: 2% more, at least $0.002
  --afuel          first the free checks at x402 Doctor of the AFUEL wallet that is linked to the vault
  --dry-run        ask the seller and X Layer, and pay nothing
Ends with 0: done. 1: nothing was paid. 2: paid, but without a good answer. 3: not known if it was paid. After 2 or 3, don't simply buy it again.`;

/** { vault, key, code } from the file the page saved for the agent. */
export function openAgentFile(text) {
  let f; try { f = JSON.parse(text); } catch { f = null; }
  if (typeof f?.seed === "string") throw new Error("This is the owner's key file. An agent must never have that one: give it the other file, \"for the agent\".");
  if (!isAddress(f?.vault ?? "") || !isAddress(f?.code ?? "") || !/^0x[0-9a-fA-F]{64}$/.test(f?.agent_key ?? "")) throw new Error("This is not the file that the page saved for the agent.");
  return { vault: f.vault, key: f.agent_key, code: f.code };
}

const clean = (s) => String(s).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").slice(0, 500); // words of a server, on one line
export async function main(argv, { ask = rpc(), fetchImpl = (...a) => fetch(...a), out = (b) => process.stdout.write(b), say = (s) => process.stderr.write(`${s}\n`), watch, ...how } = {}) {
  let o, file, url, more, last = null; // last: the payment that was sent
  try { ({ values: o, positionals: [file, url, ...more] } = parseArgs({ args: argv, allowPositionals: true, options: { max: { type: "string" }, method: { type: "string" }, body: { type: "string" }, out: { type: "string" }, "direct-only": { type: "boolean" }, afuel: { type: "boolean" }, "dry-run": { type: "boolean" }, help: { type: "boolean" } } })); } catch (e) { say(`${e.message}\n\n${HELP}`); return 1; }
  if (o.help || !file || more.length || (url !== undefined && !URL.canParse(url))) { say(HELP); return o.help ? 0 : 1; }
  const ends = () => (last?.paid ? 2 : last?.paid === null ? 3 : 1); watch?.(ends);
  try {
    const { vault, key, code } = openAgentFile(readFileSync(file, "utf8")), state = await readVault(ask, vault, { code });
    if (!state) throw new Error(`There is no vault at ${vault} on X Layer.`);
    const { rules } = state, stopped = /^0x0{40}$/.test(rules.agent) || rules.perDay === 0 || rules.perPayment === 0n;
    if (url === undefined) {
      const day = await today(ask, state), r = await fetchImpl(`${DOCTOR}/api/v1/vault/list`, { signal: AbortSignal.timeout(15_000) }).then((a) => a.json()).catch(() => null);
      out(`The vault ${state.vault} has ${dollars(state.balance)}.\n`);
      out(stopped ? "Its owner stopped it: it pays nobody now.\n" : `It pays at most ${dollars(rules.perPayment)} at a time, ${rules.perDay} times a day (UTC). ${day.next === null ? "All of today's payments are used." : `Used today: ${day.used}.`}\n`);
      const other = r?.on_chain?.list && r.on_chain.list.toLowerCase() !== rules.list.toLowerCase(), hosts = [...new Set((other ? [] : r?.sellers ?? []).flatMap((s) => s.hosts ?? []))].map(clean).sort();
      out(hosts.length ? `It may pay these sellers directly:\n${hosts.map((h) => `  ${h}`).join("\n")}\nAnd through Fizzl Pay, sellers on Base that passed the daily test for a week.\n` : other ? "It follows another seller list than x402 Doctor's, and this program only knows that one.\n" : "The seller list can't be read now.\n");
      return 0;
    }
    if (stopped) throw new Error("The owner stopped this vault: it pays nobody now.");
    const pay = vaultPayer({ vault, key, code, doctor: DOCTOR, ask, fetchImpl, ...how });
    const init = { method: o.method ?? (o.body ? "POST" : "GET"), ...(o.body ? { body: o.body, headers: { "content-type": "application/json" } } : {}) };
    const terms = { max: o.max ?? rules.perPayment, ...(o["direct-only"] ? {} : { through: FIZZL_PAY }) };
    const what = (p) => `${dollars(p.value)}${p.request.url === url ? "" : " (Fizzl Pay, for the seller)"}, payment ${p.n + 1} of ${rules.perDay} today`;
    if (o["dry-run"]) {
      const { first, payment } = await pay.look(url, init, terms);
      say(payment ? `X Layer would let this through: ${what(payment)}. Nothing was paid.` : first.ok ? `The seller asks no money (HTTP ${first.status}).` : `The seller refuses before any payment (HTTP ${first.status}): ${clean(await first.text())}`);
      return payment || first.ok ? 0 : 1;
    }
    // The file is there before anything is paid, and never one that was there already.
    let to = null, given = false, written = false;
    if (o.out) try { to = openSync(o.out, "wx"); } catch (e) { throw new Error(e.code === "EEXIST" ? `Nothing was paid: ${o.out} is there already. Give --out another name.` : `Nothing was paid: ${o.out} can't be made (${e.code}).`); }
    const give = async (response) => {
      given = true;
      const body = Buffer.from(await response.arrayBuffer());
      if (!response.ok) say(`HTTP ${response.status}`);
      if (to !== null && response.ok) try { writeFileSync(to, body); written = true; say(`Written to ${o.out} (${body.length} bytes).`); return; } catch (e) { say(`Could not write to ${o.out}: ${clean(e.message)}. The answer:`); }
      out(body);
    };
    try {
      const tell = (p, words) => say(`${words[p.paid]}: ${what(p)}.${p.transaction ? ` The seller gives this transaction: https://www.oklink.com/x-layer/tx/${p.transaction}` : ""}`), known = { true: "Paid", false: "Not paid, and it can't be any more" };
      const { response, error, payment } = await pay.finish(url, init, { ...terms, ...(o.afuel ? { afuel: true } : {}),
        // Each said before the next thing that can take long or go wrong: whatever that does to this program, the money can have gone out.
        sending: (p) => { last = { ...p, paid: null }; say(`Sending ${what(p)}. Don't buy it again before this says how it ended.`); },
        sent: (p) => { last = p; tell(p, { ...known, null: "Sent, and not known yet if it was paid" }); },
        waiting: async ({ response: r, seconds }) => { if (r) await give(r); say(`${r ? "That is the seller's answer. " : ""}Waiting to know if it was paid, ${seconds} seconds at most.`); } });
      if (payment && payment.paid !== last?.paid) tell(payment, known); else if (payment?.paid === null) say("Still not known if it was paid.");
      if (!payment) say("Nothing was paid: the seller asked no money.");
      last = payment;
      if (!response) { say(`No answer: ${clean(error?.message)}`); return ends(); }
      if (!given) await give(response);
      if (error) say(`The answer stopped halfway: ${clean(error.message)}`);
      return response.ok && !error && (!payment || payment.paid) ? 0 : ends();
    } finally { if (to !== null) { closeSync(to); if (!written) try { unlinkSync(o.out); } catch { /* gone already */ } } }
  } catch (e) { say(e instanceof NotPaid ? `Nothing was paid (${e.code}): ${clean(e.message)}` : clean(e.message)); return ends(); }
}

const started = (() => { try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } })();
if (started) {
  // Whoever reads the answer can go away halfway ("| head"), and then writing fails later and elsewhere. The end still says what happened to the money.
  let ends = () => 1;
  process.stdout.on("error", () => process.exit(ends())); process.stderr.on("error", () => {});
  process.on("uncaughtException", (e) => { process.stderr.write(`${clean(e?.message)}\n`); process.exit(ends()); });
  process.exitCode = await main(process.argv.slice(2), { watch: (f) => { ends = f; } });
}
