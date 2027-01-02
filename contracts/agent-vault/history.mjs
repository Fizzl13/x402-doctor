// What happened in a vault: who it paid, what its owner changed and took out, newest first. Read from X Layer alone, by whoever looks;
// nobody keeps it. For the page (page.mjs).
//
// X Layer's nodes give events of 100 blocks at most, and a day is 86,400 blocks: asking for the events of a month is not possible. But the vault
// says where to look. A payment carries the UTC day and a number below the owner's payments a day, and the token remembers which are used; each thing
// the owner does raises the vault's own number by one. Nodes also answer for old blocks. So the block of each is looked up, and then one question for
// the events of that one block says the rest.
import { decodeEventLog, decodeFunctionResult, encodeFunctionData, getAddress, keccak256, pad, parseAbi, toHex } from "viem";
import { ABIS } from "./abis.mjs";
import * as V from "./vault.mjs";

const MULTICALL = "0xcA11bde05977b3631167028862bE2a173976CA11"; // Multicall3, at this address on nearly every chain: many questions in one
const abi = parseAbi([
  "function aggregate3((address target,bool allowFailure,bytes callData)[] calls) view returns ((bool success,bytes returnData)[])",
  "function authorizationState(address,bytes32) view returns (bool)",
]);
const [USED, MOVED] = ["AuthorizationUsed(address,bytes32)", "Transfer(address,address,uint256)"].map((e) => keccak256(toHex(e)));
const STEPS = 20, NUMBERS = 1000, QUESTIONS = 5; // the owner's newest steps; numbers looked at per day, and per question; questions in all
const hex = (n) => `0x${n.toString(16)}`, number = (x) => Number(BigInt(x));
const behind = () => new Error("X Layer's node doesn't have all of this vault's past now. Try again in a minute.");

/** For each question the first block with a yes. `said(block)`: the answers to all of them in that block. Each is no in `no`, yes in `yes`, and changes once. */
export async function firstBlocks(said, count, no, yes, wide = 8) {
  const at = Array.from({ length: count }, () => ({ no, yes }));
  for (;;) {
    const open = at.filter((q) => q.yes - q.no > 1);
    if (!open.length) return at.map((q) => q.yes);
    const each = Math.max(1, Math.floor(wide / open.length)), blocks = new Set();
    for (const q of open) for (let i = 1; i <= each && blocks.size < wide; i++) blocks.add(q.no + Math.max(1, Math.floor(((q.yes - q.no) * i) / (each + 1))));
    const answers = await Promise.all([...blocks].map(async (b) => [b, await said(b)]));
    for (const [b, a] of answers) at.forEach((q, i) => { if (a[i]) q.yes = Math.min(q.yes, b); else q.no = Math.max(q.no, b); });
  }
}

/** { rows, payments, older, from, capped, others }. Only for a vault that the factory made (wallet.mjs isFromFactory): another one can log what it likes.
 *  rows: what the owner did, newest first: { kind: "made" | "rules" | "withdrawn" | "owner", at, block, order, tx, … }; new rules with the ones `before`. payments: how many the agent made.
 *  older(): the next ten payments, newest first: { kind: "paid", at, block, order, tx, to, value }; [] when there are no more.
 *  from: null when this is all of it, or the time before which not all of it is here. capped: of some day only the first thousand numbers were looked at.
 *  others: some rules let it pay in another token than USD₮0; those payments are not here.
 *  `state` is from readVault; `since`: a block in which the vault was not there yet. */
export async function history(ask, state, { since = 0, page = 10, wide = 8 } = {}) {
  const now = number(state.block), steps = Number(state.ownerNonce), { DAY } = V;
  const call = async (to, functionName, args, from, block) => {
    const data = await ask("eth_call", [{ to, data: encodeFunctionData({ abi: from, functionName, args }) }, hex(block)]);
    if (typeof data !== "string") throw behind();
    return data === "0x" ? null : decodeFunctionResult({ abi: from, functionName, data });
  };
  const events = (block, address, topics) => ask("eth_getLogs", [{ address, ...(topics ? { topics } : {}), fromBlock: hex(block), toBlock: hex(block) }]);
  const times = new Map(), timeOf = async (b) => { // asked once, and again when that gave nothing
    if (!times.has(b)) times.set(b, ask("eth_getBlockByNumber", [hex(b), false]).then((x) => { if (!x) throw behind(); return number(x.timestamp); }).catch((e) => { times.delete(b); throw e; }));
    return times.get(b);
  };

  // What the owner did. Step 0 is the vault itself.
  const first = Math.max(1, steps - STEPS + 1), wanted = [0, ...Array.from({ length: steps - first + 1 }, (_, i) => first + i)];
  const blocks = await firstBlocks(async (b) => { const n = await call(state.vault, "ownerNonce", [], ABIS.AgentVault, b); return wanted.map((k) => n !== null && Number(n) >= k); }, wanted.length, since, now, wide);
  const made = blocks[0], known = blocks[1] ?? now, rows = [];
  for (const b of [...new Set(blocks)].sort((x, y) => x - y)) {
    const before = rows.length, [logs, at] = await Promise.all([events(b, state.vault), timeOf(b)]);
    for (const l of [...logs].sort((x, y) => number(x.logIndex) - number(y.logIndex))) {
      let e; try { e = decodeEventLog({ abi: ABIS.AgentVault, topics: l.topics, data: l.data }); } catch { continue; }
      const row = { at, block: b, order: number(l.logIndex), tx: l.transactionHash };
      if (e.eventName === "Created") rows.push({ kind: "made", ...row });
      else if (e.eventName === "RulesChanged") { const last = rows.at(-1); if (last?.kind === "made" && !last.rules) last.rules = e.args.rules; else rows.push({ kind: "rules", ...row, rules: e.args.rules }); }
      else if (e.eventName === "Withdrawn") rows.push({ kind: "withdrawn", ...row, token: e.args.token, to: e.args.to, amount: e.args.amount });
      else if (e.eventName === "OwnerChanged") rows.push({ kind: "owner", ...row });
    }
    // Each step leaves one event. Fewer: the node doesn't have them (yet).
    if (rows.length - before < blocks.filter((x) => x === b).length) throw behind();
  }
  if (!rows[0]?.rules) throw behind();
  // The rules that held before the oldest step that is here: of older steps only what they came to.
  if (first > 1) rows.splice(1, rows.findIndex((r) => r.block >= known) - 1); // a step in the very block that made the vault
  const ruled = rows.filter((r) => r.rules);
  if (first > 1) { const rules = await call(state.vault, "rules", [], ABIS.AgentVault, known - 1); if (!rules) throw behind(); ruled.splice(0, 1, { at: 0, rules }); }
  ruled.forEach((r, i) => { if (r.kind === "rules") r.before = ruled[i - 1].rules; });

  // Which numbers could be used: of each UTC day as many as the rules of that day allowed at most.
  const oldest = first > 1 ? await timeOf(known) : rows[0].at, today = Math.floor(state.now / DAY), start = Math.floor(oldest / DAY), ask5 = [];
  let from = first > 1 ? oldest : null, capped = false;
  for (let d = today; d >= start; d--) {
    const most = Math.max(...ruled.filter((r, i) => r.at < (d + 1) * DAY && (ruled[i + 1]?.at ?? Infinity) >= d * DAY).map((r) => r.rules.perDay));
    const n = Math.min(most, NUMBERS);
    if (ask5.length + n > NUMBERS * QUESTIONS) { from = (d + 1) * DAY; break; }
    capped ||= most > n;
    for (let i = 0; i < n; i++) ask5.push(V.dayNonce(d * DAY, i));
  }
  const usedAt = async (nonces, block) => {
    const said = await call(MULTICALL, "aggregate3", [nonces.map((n) => ({ target: V.USDT.address, allowFailure: false, callData: encodeFunctionData({ abi, functionName: "authorizationState", args: [state.vault, n] }) }))], abi, block);
    if (said?.length !== nonces.length) throw behind();
    return said.map((s) => BigInt(s.returnData) === 1n);
  };
  const parts = Array.from({ length: Math.ceil(ask5.length / NUMBERS) }, (_, i) => ask5.slice(i * NUMBERS, (i + 1) * NUMBERS));
  const which = async (p, block) => { const is = await usedAt(p, block); return p.filter((_, i) => is[i]); };
  const used = (await Promise.all(parts.map((p) => which(p, now)))).flat().sort((a, b) => (a < b ? 1 : -1));
  // Of the oldest day also what came before that step is left out.
  if (from === oldest) { const last = used.filter((n) => n < V.dayNonce((start + 1) * DAY, 0)); if (last.length) { const earlier = await which(last, known - 1); used.splice(0, used.length, ...used.filter((n) => !earlier.includes(n))); } }

  let shown = 0;
  const older = async () => {
    const some = used.slice(shown, shown + page);
    if (!some.length) return [];
    const at = await firstBlocks((b) => usedAt(some, b), some.length, made - 1, now, wide), its = pad(state.vault.toLowerCase());
    const logs = new Map(await Promise.all([...new Set(at)].map(async (b) => [b, await events(b, V.USDT.address, [[USED, MOVED], its])])));
    const out = await Promise.all(some.map(async (nonce, i) => {
      // The token says first which number, and right after it where the money went.
      const all = logs.get(at[i]), mark = all.find((l) => l.topics[0] === USED && l.topics[1] === its && l.topics[2] === nonce);
      const move = mark && all.find((l) => l.topics[0] === MOVED && l.topics[1] === its && l.transactionHash === mark.transactionHash && number(l.logIndex) === number(mark.logIndex) + 1);
      if (!move) throw behind();
      return { kind: "paid", at: await timeOf(at[i]), block: at[i], order: number(mark.logIndex), tx: mark.transactionHash, to: getAddress(`0x${move.topics[2].slice(26)}`), value: BigInt(move.data) };
    }));
    shown += some.length;
    return out.sort(newest);
  };
  return { rows: rows.sort(newest), payments: used.length, older, from, capped, others: ruled.some((r) => r.rules.token.toLowerCase() !== V.USDT.address.toLowerCase()) };
}
export const newest = (a, b) => b.block - a.block || b.order - a.order;
