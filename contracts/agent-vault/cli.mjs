// What an agent runs to buy with a vault: one file, no install. Served as https://x402-doctor.fizzl.eu/vault-agent.mjs (npm run build puts
// this, agent.mjs and what they use in that one file). Needs Node 20 or newer, and the agent's file that the page /vault saved.
//
//   node vault-agent.mjs agent-key.json                          what is in the vault, what is left of today, and which sellers it may pay
//   node vault-agent.mjs agent-key.json https://… --max 0.01     buys: the answer goes to stdout, what was paid to stderr
//
// Or in code: import { vaultPayer, openAgentFile } from "./vault-agent.mjs".
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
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
  --out file       write the answer to a file
  --direct-only    pay only sellers that take USD₮0 on X Layer. Otherwise one that only takes USDC on Base is paid through Fizzl Pay: 2% more, at least $0.002
  --afuel          first the free checks at x402 Doctor of the AFUEL wallet that is linked to the vault
  --dry-run        ask the seller and X Layer, and pay nothing`;

/** { vault, key, code } from the file the page saved for the agent. */
export function openAgentFile(text) {
  let f; try { f = JSON.parse(text); } catch { f = null; }
  if (typeof f?.seed === "string") throw new Error("This is the owner's key file. An agent must never have that one: give it the other file, \"for the agent\".");
  if (!isAddress(f?.vault ?? "") || !isAddress(f?.code ?? "") || !/^0x[0-9a-fA-F]{64}$/.test(f?.agent_key ?? "")) throw new Error("This is not the file that the page saved for the agent.");
  return { vault: f.vault, key: f.agent_key, code: f.code };
}

const clean = (s) => String(s).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").slice(0, 500); // words of a server, on one line
export async function main(argv, { ask = rpc(), fetchImpl = (...a) => fetch(...a), out = (b) => process.stdout.write(b), say = (s) => process.stderr.write(`${s}\n`), pause } = {}) {
  let o, file, url, more;
  try { ({ values: o, positionals: [file, url, ...more] } = parseArgs({ args: argv, allowPositionals: true, options: { max: { type: "string" }, method: { type: "string" }, body: { type: "string" }, out: { type: "string" }, "direct-only": { type: "boolean" }, afuel: { type: "boolean" }, "dry-run": { type: "boolean" }, help: { type: "boolean" } } })); } catch (e) { say(`${e.message}\n\n${HELP}`); return 1; }
  if (o.help || !file || more.length || (url !== undefined && !URL.canParse(url))) { say(HELP); return o.help ? 0 : 1; }
  try {
    const { vault, key, code } = openAgentFile(readFileSync(file, "utf8")), state = await readVault(ask, vault, { code });
    if (!state) throw new Error(`There is no vault at ${vault} on X Layer.`);
    const { rules } = state, stopped = /^0x0{40}$/.test(rules.agent) || rules.perDay === 0 || rules.perPayment === 0n;
    if (url === undefined) {
      const day = await today(ask, state), r = await fetchImpl(`${DOCTOR}/api/v1/vault/list`, { signal: AbortSignal.timeout(15_000) }).then((a) => a.json()).catch(() => null);
      out(`The vault ${state.vault} has ${dollars(state.balance)}.\n`);
      out(stopped ? "Its owner stopped it: it pays nobody now.\n" : `It pays at most ${dollars(rules.perPayment)} at a time, ${rules.perDay} times a day (UTC). ${day.next === null ? "All of today's payments are used." : `Used today: ${day.used}.`}\n`);
      const hosts = [...new Set((r?.sellers ?? []).flatMap((s) => s.hosts ?? []))].map(clean).sort();
      out(hosts.length ? `It may pay these sellers directly:\n${hosts.map((h) => `  ${h}`).join("\n")}\nAnd through Fizzl Pay, sellers on Base that passed the daily test for a week.\n` : "The seller list can't be read now.\n");
      return 0;
    }
    if (stopped) throw new Error("The owner stopped this vault: it pays nobody now.");
    const pay = vaultPayer({ vault, key, code, doctor: DOCTOR, ask, fetchImpl, ...(pause === undefined ? {} : { pause }) });
    const init = { method: o.method ?? (o.body ? "POST" : "GET"), ...(o.body ? { body: o.body, headers: { "content-type": "application/json" } } : {}) };
    const terms = { max: o.max ?? rules.perPayment, ...(o["direct-only"] ? {} : { through: FIZZL_PAY }) };
    const what = (p) => `${dollars(p.value)}${p.request.url === url ? "" : " (Fizzl Pay, for the seller)"}, payment ${p.n + 1} of ${rules.perDay} today`;
    if (o["dry-run"]) {
      const { first, payment } = await pay.look(url, init, terms);
      say(payment ? `X Layer would let this through: ${what(payment)}. Nothing was paid.` : first.ok ? `The seller asks no money (HTTP ${first.status}).` : `The seller refuses before any payment (HTTP ${first.status}): ${clean(await first.text())}`);
      return payment || first.ok ? 0 : 1;
    }
    const { response, error, payment } = await pay.finish(url, init, { ...terms, ...(o.afuel ? { afuel: true } : {}) });
    say(payment ? `${{ true: "Paid", false: "Not paid, and it can't be any more", null: "Not known if it was paid" }[payment.paid]}: ${what(payment)}.${payment.transaction ? ` https://www.oklink.com/x-layer/tx/${payment.transaction}` : ""}` : "Nothing was paid: the seller asked no money.");
    if (!response) { say(`No answer: ${clean(error?.message)}`); return 1; }
    const body = Buffer.from(await response.arrayBuffer());
    if (!response.ok) say(`HTTP ${response.status}`);
    if (o.out && response.ok) { writeFileSync(o.out, body); say(`Written to ${o.out} (${body.length} bytes).`); } else out(body);
    return response.ok && payment?.paid !== false && payment?.paid !== null ? 0 : 1;
  } catch (e) { say(e instanceof NotPaid ? `Nothing was paid (${e.code}): ${clean(e.message)}` : clean(e.message)); return 1; }
}

const started = (() => { try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } })();
if (started) process.exitCode = await main(process.argv.slice(2));
