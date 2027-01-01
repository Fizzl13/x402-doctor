'use strict';

// Sends what the owner of an agent vault on X Layer signed (contracts/agent-vault), and pays the network fee, so an owner needs no wallet and
// no OKB. The contracts let anybody send these: the owner's ML-DSA-65 signature is what counts, and it covers every word of it. So this
// server can send it or not, and nothing else: it never sees a key, holds no money of a customer, and can't change an amount or an address.
// Whoever wants to do without it sends the same call from a wallet of their own.
//
// It sends four calls and no others: `create` at our factory, for a vault that holds USD₮0 and follows our seller list, and `setRules`,
// `withdraw` and `changeOwner` at a vault of that factory. Money goes out to no address on the OFAC list, and without a list to none at all.
//
// The fee comes from an account of its own (VAULT_SEND_KEY, 64 hex) with a little OKB and no power over anything. Without that key this is
// off, and the page uses the owner's own wallet. What it can lose is what is in it: one call at a time, at most GAS_CAP gas at PRICE_CAP,
// asked of X Layer first, and a number of calls a visitor and a day (counted in memory: a restart starts it again).
const { concatHex, decodeErrorResult, decodeFunctionData, encodeFunctionData, getContractAddress, encodeAbiParameters, keccak256, isAddress, parseAbi, zeroAddress } = require('viem');
const { privateKeyToAccount } = require('viem/accounts');
const { canScreen } = require('./sanctions');

const CHAIN_ID = 196;
const RPC_URLS = ['https://rpc.xlayer.tech', 'https://xlayerrpc.okx.com'];
const USDT = '0x779ded0c9e1022225f8e0630b35a9b54be713736';
// What a vault may give back through here: dollars of a kind that can end up in one by mistake, and OKB. Another token is a contract of somebody else, run on our fee.
const TAKE_OUT = new Set([USDT, '0x1e4a5963abfd975d8c9021ce480b42188849d41d', '0x74b7f16337b8972027f6196a17a631ac6de26d22', zeroAddress]);
const GAS_CAP = 700_000n; // a new vault takes about 303,000
const PRICE_CAP = 500_000_000n; // 0.5 gwei; X Layer asks 0.02
const LOW = GAS_CAP * PRICE_CAP; // less than one call at the highest price: then it is closed
const A_VISITOR = 12, A_DAY = 300, WAITING = 6;
const LANDS_MS = 30_000;

// As in contracts/agent-vault/src; a test keeps them in step with what was compiled.
const RULES = 'struct Rules { address agent; address token; address list; uint128 perPayment; uint32 perDay; uint32 maxListAge; }';
const APPROVAL = 'struct Approval { uint256 deadline; bytes publicKey; bytes signature; }';
const FACTORY = parseAbi([RULES, 'function create(Rules rules, bytes32 salt, bytes publicKey, bytes signature) returns (address vault)']);
const VAULT = parseAbi([RULES, APPROVAL, 'function setRules(Rules rules_, Approval approval)', 'function withdraw(address token, address to, uint256 amount, Approval approval)', 'function changeOwner(bytes newPublicKey, bytes newSignature, Approval approval)']);
const ERRORS = parseAbi(['error BadSignature()', 'error CreateFailed()', 'error Expired()', 'error BadRules()', 'error TransferFailed()', 'error AlreadySetUp()', 'error Error(string)']);
const WORDS = { BadSignature: 'the signature is not the one X Layer expects now', CreateFailed: 'this vault is there already', Expired: 'it was signed more than 15 minutes ago', BadRules: 'the rules are not right', TransferFailed: 'the money can\'t be moved' };

class SendError extends Error { constructor(status, code, message) { super(message); this.status = status; this.code = code; } }
const no = (status, code, message) => { throw new SendError(status, code, message); };
const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();

function accountOf(raw) {
  const key = String(raw ?? '').trim().replace(/^0x/, '');
  if (!key) return null;
  try { if (/^[0-9a-fA-F]{64}$/.test(key)) return privateKeyToAccount(`0x${key}`); } catch { /* not a key */ }
  console.error('[vault-send] off: its key is not 64 hex characters');
  return null;
}

function createVaultSend({ env = process.env, sanctions = null, fetchImpl = globalThis.fetch, now = () => Date.now(), contracts = null, pauseMs = 1000 } = {}) {
  const account = accountOf(env.VAULT_SEND_KEY);
  let at = contracts;
  if (!at) { try { at = require('../contracts/agent-vault/deployments.json').xlayer || null; } catch { /* none yet */ } }
  const urls = [env.XLAYER_RPC_URL, ...RPC_URLS].filter(Boolean);
  const proxy = at && concatHex(['0x363d3d373d3d3d363d73', at.code, '0x5af43d82803e903d91602b57fd5bf3']).toLowerCase();
  const initHash = at && keccak256(concatHex(['0x3d602d80600a3d3981f3363d3d373d3d3d363d73', at.code, '0x5af43d82803e903d91602b57fd5bf3']));
  let turn = Promise.resolve(), waiting = 0;
  let counted = { day: '', all: 0, by: new Map() };
  let seen = null; // { at, low }: the balance, looked at once a minute

  // One question to X Layer. An answer of a contract is final; a node that doesn't answer isn't.
  async function ask(method, params) {
    let last;
    for (const url of urls) {
      let j;
      try {
        const res = await fetchImpl(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(6_000) });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        j = await res.json();
      } catch (err) { last = err; continue; }
      if (!j.error) return j.result;
      const data = typeof j.error.data === 'string' ? j.error.data : j.error.data?.data;
      last = Object.assign(new Error(j.error.message || 'an error'), { refused: /^0x[0-9a-f]{8,}$/i.test(data ?? '') || /revert/i.test(j.error.message ?? ''), data });
      if (last.refused) throw last;
    }
    throw last;
  }
  const chain = async (method, params) => { try { return await ask(method, params); } catch (err) { if (err.refused) throw err; console.warn(`[vault-send] ${method}: ${err.message}`); return no(503, 'chain_unreachable', 'X Layer gives no answer now. Nothing was sent. Try again in a minute.'); } };

  const today = () => {
    const day = new Date(now()).toISOString().slice(0, 10);
    if (counted.day !== day) counted = { day, all: 0, by: new Map() };
    return counted;
  };
  async function balanceIsLow() {
    if (!seen || now() - seen.at > 60_000) {
      const balance = BigInt(await chain('eth_getBalance', [account.address, 'latest']));
      if (balance < LOW && !seen?.low) console.error(`[vault-send] closed: ${account.address} is almost out of OKB on X Layer`);
      seen = { at: now(), low: balance < LOW };
    }
    return seen.low;
  }

  /** Whether it sends now: { open, sends } or { open: false, why }. */
  async function status() {
    if (!account || !at) return { open: false, why: 'off' };
    if (today().all >= A_DAY) return { open: false, why: 'used_up' };
    try { if (await balanceIsLow()) return { open: false, why: 'closed' }; } catch { return { open: false, why: 'chain_unreachable' }; }
    return { open: true, sends: ['create', 'setRules', 'withdraw', 'changeOwner'], network: `eip155:${CHAIN_ID}` };
  }

  // What is asked, read from the call itself: { fn, vault, people }. Written out again it must be the same bytes, so nothing hides behind it.
  function readCall(to, data) {
    if (!isAddress(to ?? '', { strict: false }) || typeof data !== 'string' || !/^0x([0-9a-f]{2})+$/i.test(data) || data.length > 26_000) no(400, 'bad_call', 'Send { to, data }: a call that the vault\'s owner signed.');
    const making = same(to, at.factory), abi = making ? FACTORY : VAULT;
    let call; try { call = decodeFunctionData({ abi, data }); if (!same(encodeFunctionData({ abi, functionName: call.functionName, args: call.args }), data)) throw new Error(); } catch { no(400, 'bad_call', 'This server only sends a new vault, new rules, a withdrawal or a new owner, as the owner signed it.'); }
    const { functionName: fn, args } = call;
    if (!making) {
      if (fn === 'withdraw' && !TAKE_OUT.has(args[0].toLowerCase())) no(400, 'other_token', 'This server takes out USD₮0, USDT, USDC and OKB. Send another token with your own wallet.');
      const stops = fn === 'setRules' && (args[0].perDay === 0 || args[0].perPayment === 0n || same(args[0].agent, zeroAddress));
      return { fn, vault: to, stops, people: fn === 'withdraw' ? [args[1]] : fn === 'setRules' && !stops ? [args[0].agent] : [] };
    }
    const [rules, salt, publicKey] = args;
    if (!same(rules.token, USDT) || !same(rules.list, at.list)) no(400, 'other_rules', 'This server makes vaults that hold USD₮0 and follow x402 Doctor\'s seller list. Make another kind with your own wallet.');
    const hash = keccak256(publicKey), { components } = FACTORY[0].inputs[0];
    const where = keccak256(encodeAbiParameters([{ type: 'bytes32' }, { type: 'tuple', components }, { type: 'bytes32' }], [hash, rules, salt]));
    return { fn, vault: getContractAddress({ opcode: 'CREATE2', from: at.factory, salt: where, bytecodeHash: initHash }), people: [rules.agent] };
  }
  async function screen(people) {
    const who = people.filter((p) => !same(p, zeroAddress));
    if (!sanctions?.enabled || !who.length) return;
    if (!(await canScreen(sanctions))) no(503, 'no_list', 'There is no current sanctions list here to check the address against, so this server sends nothing now. Your own wallet can send it.');
    for (const p of who) {
      const said = sanctions.check(p);
      if (!said) no(503, 'no_list', 'There is no current sanctions list here to check the address against, so this server sends nothing now. Your own wallet can send it.');
      if (said.listed) no(403, 'sanctioned', 'That address is on the sanctions list of the US Treasury. This server sends nothing for it.');
    }
  }
  const why = (err) => { try { const d = decodeErrorResult({ abi: ERRORS, data: err.data }); return d.errorName === 'Error' ? String(d.args[0]).slice(0, 200) : WORDS[d.errorName] || d.errorName; } catch { return 'the vault does not accept it'; } };

  async function sendNow({ to, data }) {
    const tx = { from: account.address, to, data };
    let gas;
    try { await chain('eth_call', [tx, 'latest']); gas = BigInt(await chain('eth_estimateGas', [tx])) * 12n / 10n; } catch (err) { if (err instanceof SendError) throw err; no(409, 'refused', `X Layer would refuse this: ${why(err)}. Nothing was sent.`); }
    const price = BigInt(await chain('eth_gasPrice', [])) * 15n / 10n;
    if (gas > GAS_CAP || price > PRICE_CAP) no(503, 'too_dear', 'The network fee is unusually high now. Nothing was sent. Try again later, or send it with your own wallet.');
    if (await balanceIsLow()) no(503, 'closed', 'This server sends nothing now. Your own wallet can send it.');
    for (let i = 0; ; i++) {
      const nonce = Number(BigInt(await chain('eth_getTransactionCount', [account.address, 'pending'])));
      const signed = await account.signTransaction({ to, data, chainId: CHAIN_ID, nonce, gas, gasPrice: price, type: 'legacy' }), hash = keccak256(signed);
      let said = null;
      try { await ask('eth_sendRawTransaction', [signed]); } catch (err) { said = err.message; }
      // A node can take it and still answer with an error, and the second node says "already known" about what the first one took.
      if (!said || /already known|already imported/i.test(said) || (await ask('eth_getTransactionByHash', [hash]).catch(() => null))) return hash;
      // Another number is needed: a node was a block behind. Any other answer: it may have been taken, so its hash is told, and nothing is sent again.
      if (!/nonce too low|replacement transaction underpriced/i.test(said)) { console.warn(`[vault-send] ${said.slice(0, 200)}`); return hash; }
      if (i === 2) no(503, 'busy', 'X Layer didn\'t take it. Nothing was sent. Try again in a minute.');
      await new Promise((r) => setTimeout(r, pauseMs));
    }
  }
  // The next one waits until this one is in a block, so two never have the same number.
  async function landed(hash) {
    for (let waited = 0; waited < LANDS_MS; waited += 1000) {
      if (await ask('eth_getTransactionReceipt', [hash]).catch(() => null)) return;
      await new Promise((r) => setTimeout(r, pauseMs));
    }
  }

  /** Sends one call for `visitor`: { transaction, vault, sent: fn }. It doesn't wait for the block: who asked looks on X Layer itself. */
  async function send({ to, data } = {}, visitor = '') {
    if (!account || !at) no(503, 'off', 'This server doesn\'t send for owners now. Your own wallet can send it.');
    const { fn, vault, people, stops = false } = readCall(to, data), more = stops ? 2 : 1; // an agent can still be stopped when the day's number is used up, and without a sanctions list
    if (waiting >= WAITING) no(503, 'busy', 'It is busy. Nothing was sent. Try again in a minute.');
    waiting++;
    let hash = null;
    const before = turn;
    let done; turn = new Promise((r) => { done = r; });
    try {
      await before;
      const count = today();
      if (count.all >= A_DAY * more) no(429, 'used_up', 'This server has sent all it sends in a day. Your own wallet can send it, or try again after midnight UTC.');
      if ((count.by.get(visitor) ?? 0) >= A_VISITOR * more) no(429, 'used_up', `This server sends ${A_VISITOR} changes a day for one visitor. Your own wallet can send it, or try again after midnight UTC.`);
      await screen(people);
      if (fn === 'create') {
        if (String(await chain('eth_getCode', [vault, 'latest'])).toLowerCase() === proxy) return { transaction: null, vault, sent: fn, already: true };
      } else if (String(await chain('eth_getCode', [vault, 'latest'])).toLowerCase() !== proxy) no(404, 'not_a_vault', 'There is no agent vault at this address on X Layer.');
      hash = await sendNow({ to, data });
      count.all++; count.by.set(visitor, (count.by.get(visitor) ?? 0) + 1);
      return { transaction: hash, vault, sent: fn };
    } finally {
      waiting--;
      if (hash) landed(hash).finally(done); else done();
    }
  }
  return { status, send, address: account?.address ?? null };
}

module.exports = { createVaultSend, SendError, FACTORY, VAULT, A_VISITOR, A_DAY, GAS_CAP, PRICE_CAP };
