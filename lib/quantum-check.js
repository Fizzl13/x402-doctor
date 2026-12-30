'use strict';

// The quantum check: is the public key of this wallet already visible on chain?
//
// The signatures most chains use (secp256k1, Ed25519) can be broken by a large enough quantum computer that has the PUBLIC
// key. No such computer exists today. A wallet whose public key was never shown gives it nothing to start from, so the
// useful question for an owner is whether the key is out there yet, and what the chain offers instead.
//
//   check(address) -> { address, chain, outcome, title, why, evidence, looked_at, not_looked_at, owners?, today, checked_at }
//
// outcome:
//   visible       the public key (or that of every signer) can be read or worked out from the chain; evidence says where;
//   not_seen      nothing found where we looked. Never "hidden" and never "safe": the lists say where we did and didn't look;
//   post_quantum  the account signs with a post-quantum key (Algorand's Falcon-1024 accounts);
//   split         one of the vaults of contracts/agent-vault: the owner's key is post-quantum, the agent's isn't;
//   cannot_say    a contract, a program address, a multisig that never signed, or a chain that didn't answer.
//
// EVM, the part that is easy to get wrong: a transaction count of 0 does NOT mean the key was never shown. An x402 payment
// (EIP-3009) and a Permit are signatures that somebody else puts on chain, and the public key follows from a signature.
// Read-only: public chain nodes, no key, nothing signed or sent.

const crypto = require('node:crypto');
const { isAlgorandAddress, isStellarAddress, isSolanaAddress, isXrplAddress, base58Decode } = require('./networks');

// One address is the same key on every EVM chain, so one signature on any of them shows it. `usdc` has Circle's permit
// counter, nonces(address).
const EVM = [
  { id: 'eip155:1', name: 'Ethereum', rpcs: ['https://ethereum-rpc.publicnode.com', 'https://eth.drpc.org'], usdc: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', explorer: 'https://etherscan.io' },
  { id: 'eip155:8453', name: 'Base', rpcs: ['https://base-rpc.publicnode.com', 'https://mainnet.base.org', 'https://base.drpc.org'], usdc: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', explorer: 'https://basescan.org' },
  { id: 'eip155:137', name: 'Polygon', rpcs: ['https://polygon-bor-rpc.publicnode.com', 'https://polygon.drpc.org'], usdc: '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359', explorer: 'https://polygonscan.com' },
  { id: 'eip155:42161', name: 'Arbitrum', rpcs: ['https://arb1.arbitrum.io/rpc', 'https://arbitrum.drpc.org'], usdc: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831', explorer: 'https://arbiscan.io' },
  { id: 'eip155:10', name: 'Optimism', rpcs: ['https://mainnet.optimism.io', 'https://optimism.drpc.org'], usdc: '0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85', explorer: 'https://optimistic.etherscan.io' },
  { id: 'eip155:56', name: 'BNB Chain', rpcs: ['https://bsc-dataseed.bnbchain.org', 'https://bsc-rpc.publicnode.com'], explorer: 'https://bscscan.com' },
  { id: 'eip155:43114', name: 'Avalanche', rpcs: ['https://api.avax.network/ext/bc/C/rpc', 'https://avalanche-c-chain-rpc.publicnode.com'], usdc: '0xB97EF9Ef8734C71904D8002F8b6Bc66Dd9c48a6E', explorer: 'https://snowtrace.io' },
  { id: 'eip155:196', name: 'X Layer', rpcs: ['https://rpc.xlayer.tech', 'https://xlayerrpc.okx.com'], explorer: 'https://www.oklink.com/x-layer' },
  { id: 'eip155:42220', name: 'Celo', rpcs: ['https://forno.celo.org', 'https://celo-rpc.publicnode.com'], usdc: '0xcebA9300f2b948710d2653dD7B07f33A8B32118C', explorer: 'https://celoscan.io' },
];
const MUST_ANSWER = new Set(['eip155:1', 'eip155:8453']); // without these two "not seen" would say too little
// AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce): USDC on Base, the coin and chain of most x402 payments.
const AUTHORIZATION_USED = '0x98de503528ee59b575ef0c0a2576a82497bfc029a5685b209e9ec333479b10a5';
const LOG_RPC = 'https://base-rpc.publicnode.com'; // the free node that reads 50,000 blocks at once
const LOG_SPAN = 49_000; // blocks per question; Base makes one every 2 seconds
const LOG_TIMES = 3; // about 3.4 days back
const LOG_DAYS = 3;

// Payments of my own test wallet, which the page uses as its example: it never sent a transaction itself, and what is on
// chain stays there after the days above.
const KNOWN_PAYMENTS = {
  '0xa12871853f653f76ec303b94ac4fb6c46578a3f1': { tx: '0xb732f9e05b7510340491a12c90e59ddaa8f3d452c195f1e263bd784ba91ab4a2', block: 77332044 },
};

const XRPL_RPCS = ['https://xrplcluster.com', 'https://s2.ripple.com:51234'];
const XRPL_PAGE = 100;
const XRPL_PAGES = 3;
const ALGORAND_INDEXER = 'https://mainnet-idx.algonode.cloud';
const CONCORDIUM_PROXY = 'https://wallet-proxy.mainnet.concordium.software';
const TIMEOUT_MS = 6000;

// What each chain offers today. Facts with a day and a source; look them up again before changing the day.
const TODAY = {
  evm: {
    as_of: '2026-12-30',
    text: 'An ordinary account signs with secp256k1 (ECDSA) on all of these chains. Ethereum plans accounts that can choose another signature (EIP-8141, frame transactions), without a mainnet date yet. X Layer contracts can already check ML-DSA signatures, so a smart account there can use one; an ordinary X Layer account can\'t.',
    source: 'https://pq.ethereum.org/faq/',
  },
  solana: {
    as_of: '2026-12-30',
    text: 'A Solana account signs with Ed25519. Post-quantum signatures (ML-DSA-44) run on the public test network Edgenet; the proposal for mainnet is SIMD-0759. A new kind of address goes with it, so moving over means moving the money.',
    source: 'https://github.com/solana-foundation/solana-improvement-documents/blob/main/proposals/0759-typed-transaction-signers.md',
  },
  algorand: {
    as_of: '2026-12-30',
    text: 'Algorand mainnet has accounts that sign with Falcon-1024, a post-quantum signature, since August 2026. An existing account can hand its signing over to one (rekeying) and keep its address. Ordinary accounts still sign with Ed25519.',
    source: 'https://algorand.co/blog/how-algorand-uses-post-quantum-signatures',
  },
  xrpl: {
    as_of: '2026-12-30',
    text: 'An XRP Ledger account signs with secp256k1 or Ed25519. It can swap its key and keep its address (a regular key), and a new key stays unseen until it signs. Post-quantum signatures are being tried on a test network; they are not on mainnet.',
    source: 'https://xrpl.org/docs/concepts/accounts/cryptographic-keys',
  },
  stellar: {
    as_of: '2026-12-30',
    text: 'A G… account signs with Ed25519. Stellar contracts can check ML-DSA signatures since protocol 30 (CAP-0087), so a contract account can use one. Post-quantum signers for G… accounts are planned.',
    source: 'https://github.com/stellar/stellar-protocol/blob/master/core/cap-0087.md',
  },
  concordium: {
    as_of: '2026-12-30',
    text: 'A Concordium account signs with Ed25519. I know of no post-quantum account signature on its mainnet yet.',
    source: 'https://docs.concordium.com/',
  },
};

class CheckError extends Error {
  constructor(statusCode, code, message) { super(message); this.statusCode = statusCode; this.code = code; }
}

function isConcordiumAddress(value) {
  if (!/^[1-9A-HJ-NP-Za-km-z]{50}$/.test(value)) return false;
  const bytes = base58Decode(value);
  if (!bytes || bytes.length !== 37 || bytes[0] !== 1) return false;
  const body = Buffer.from(bytes.slice(0, 33));
  const sum = crypto.createHash('sha256').update(crypto.createHash('sha256').update(body).digest()).digest();
  return sum.subarray(0, 4).equals(Buffer.from(bytes.slice(33)));
}

// The chain an address belongs to, from its form and checksum alone.
function chainOf(address) {
  if (/^0x[0-9a-fA-F]{40}$/.test(address)) return 'evm';
  if (isStellarAddress(address, 'GC')) return 'stellar';
  if (isAlgorandAddress(address)) return 'algorand';
  if (isXrplAddress(address)) return 'xrpl';
  if (isConcordiumAddress(address)) return 'concordium';
  if (isSolanaAddress(address)) return 'solana';
  return null;
}

function validateAddress(value) {
  if (typeof value !== 'string' || !value.trim()) return { error: 'address: paste a wallet address' };
  const address = value.trim();
  if (address.length > 120) return { error: 'address: that is too long for a wallet address' };
  const chain = chainOf(address);
  if (chain) return { address: chain === 'evm' ? address.toLowerCase() : address, chain };
  if (/^(bc1|[13][1-9A-HJ-NP-Za-km-z]{25,34}$)/.test(address)) return { error: 'address: Bitcoin is not covered here' };
  if (/^M[A-Z2-7]{68}$/.test(address)) return { error: 'address: paste the G… address behind this M… address' };
  return { error: 'address: not an address I know (EVM 0x…, Solana, Algorand, XRP Ledger, Stellar or Concordium). Check for a missing character' };
}

// The address of an XRP Ledger public key: RIPEMD-160 of SHA-256, with its checksum, in the ledger's own base58.
const XRPL_ALPHABET = 'rpshnaf39wBUDNEGHJKLM4PQRST7VWXYZ2bcdeCg65jkm8oFqi1tuvAxyz';
function xrplAddressOf(publicKey) {
  const sha = (b) => crypto.createHash('sha256').update(b).digest();
  const id = Buffer.concat([Buffer.from([0]), crypto.createHash('ripemd160').update(sha(Buffer.from(publicKey, 'hex'))).digest()]);
  const bytes = Buffer.concat([id, sha(sha(id)).subarray(0, 4)]);
  let n = BigInt(`0x${bytes.toString('hex')}`); let out = '';
  for (; n > 0n; n /= 58n) out = XRPL_ALPHABET[Number(n % 58n)] + out;
  for (const b of bytes) { if (b !== 0) break; out = XRPL_ALPHABET[0] + out; }
  return out;
}

const word = (address) => address.slice(2).toLowerCase().padStart(64, '0');
const isHex = (v) => typeof v === 'string' && /^0x[0-9a-f]*$/i.test(v);
const count = (v) => (isHex(v) && v.length > 2 ? BigInt(v) : null);

function createQuantumCheck({ fetchImpl = (...args) => globalThis.fetch(...args), evm = EVM, vaultCode = null, now = () => new Date(), timeoutMs = TIMEOUT_MS } = {}) {
  async function read(url, init) {
    const res = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    return { status: res.status, body: await res.json().catch(() => null) };
  }
  const post = (url, body) => read(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

  // Several calls in one question, over the chain's nodes in turn. null: no node answered all of them.
  async function ask(chain, calls) {
    for (const url of chain.rpcs) {
      try {
        const { body } = await post(url, calls.map(([method, params], i) => ({ jsonrpc: '2.0', id: i + 1, method, params })));
        if (!Array.isArray(body)) continue;
        const by = new Map(body.map((r) => [r?.id, r]));
        const out = calls.map((_, i) => by.get(i + 1));
        // A call that reverts is an answer (null); a node that doesn't answer it isn't.
        if (out.some((r) => !r || (r.error && !/revert/i.test(String(r.error.message))))) continue;
        return out.map((r) => (isHex(r.result) ? r.result : null));
      } catch { /* the next node */ }
    }
    return null;
  }

  async function onEvm(address) {
    const answers = await Promise.all(evm.map(async (chain) => {
      const out = await ask(chain, [
        ['eth_getTransactionCount', [address, 'latest']], ['eth_getCode', [address, 'latest']], ['eth_blockNumber', []],
        ...(chain.usdc ? [['eth_call', [{ to: chain.usdc, data: `0x7ecebe00${word(address)}` }, 'latest']]] : []),
      ]);
      const sent = out && count(out[0]);
      if (!out || sent === null || out[1] === null || count(out[2]) === null) return { chain, failed: true };
      return { chain, sent, code: out[1].toLowerCase(), block: Number(count(out[2])), permits: chain.usdc ? count(out[3]) ?? 0n : 0n };
    }));
    const read_ = answers.filter((a) => !a.failed);
    const failed = answers.filter((a) => a.failed).map((a) => a.chain.name);
    if (!read_.length) throw new CheckError(502, 'chain_unreachable', 'None of the chains answered. Try again in a minute; this check did not count.');
    const names = (list) => list.map((a) => a.chain.name).join(', ');
    const looked = [`transactions sent and code: ${names(read_)}`, `USDC permits: ${names(read_.filter((a) => a.chain.usdc))}`];
    const not = [...(failed.length ? [`didn't answer just now: ${failed.join(', ')}`] : []), 'other EVM chains', 'signatures for other coins and apps (Permit2, orders, other payment coins)', 'signatures that were never put on a chain (logins, messages)'];
    const link = (a) => `${a.chain.explorer}/address/${address}`;
    const base = { chain: 'evm', looked_at: looked, not_looked_at: not };

    // EIP-7702: the account handed its transactions to a contract, with a signature of its own key.
    const handed = read_.filter((a) => a.code.startsWith('0xef0100'));
    const signed = read_.filter((a) => a.code === '0x' && a.sent > 0n);
    if (handed.length || signed.length) {
      return {
        ...base, outcome: 'visible', title: 'The public key is visible',
        why: 'This account signed at least one transaction, and the public key follows from any signature. An EVM address is the same key on every EVM chain, so once is enough for all of them.',
        evidence: [
          ...signed.map((a) => ({ what: `${a.sent} transaction${a.sent === 1n ? '' : 's'} sent on ${a.chain.name}`, where: `eth_getTransactionCount at block ${a.block}`, link: link(a) })),
          ...handed.map((a) => ({ what: `handed over to a contract on ${a.chain.name} (EIP-7702), which takes this key's signature`, where: `eth_getCode at block ${a.block}`, link: link(a) })),
        ],
      };
    }

    const contracts = read_.filter((a) => a.code !== '0x');
    if (contracts.length) return onContract(address, contracts, base, link);

    const permits = read_.filter((a) => a.permits > 0n);
    if (permits.length) {
      return {
        ...base, outcome: 'visible', title: 'The public key is visible',
        why: 'This account never sent a transaction itself, but it signed a USDC permit that somebody else put on chain. The public key follows from that signature.',
        evidence: permits.map((a) => ({ what: `${a.permits} USDC permit${a.permits === 1n ? '' : 's'} used on ${a.chain.name}`, where: `nonces(address) of USDC at block ${a.block}`, link: link(a) })),
      };
    }

    const paid = await payments(address, read_.find((a) => a.chain.id === 'eip155:8453'));
    if (paid?.tx) {
      return {
        ...base, outcome: 'visible', title: 'The public key is visible',
        why: 'This account never sent a transaction itself, but it signed a USDC payment that somebody else put on chain, as x402 payments work. The public key follows from that signature.',
        evidence: [{ what: 'a signed USDC payment (EIP-3009) on Base', where: `transaction in block ${paid.block}`, tx: paid.tx, link: `https://basescan.org/tx/${paid.tx}` }],
      };
    }
    if (paid) looked.push(`signed USDC payments (EIP-3009, as in x402) on Base: the last ${LOG_DAYS} days`);
    not.unshift(paid ? `signed USDC payments on Base before that, and on the other chains` : 'signed USDC payments (EIP-3009, as in x402): the node didn\'t answer');
    const missing = answers.filter((a) => a.failed && MUST_ANSWER.has(a.chain.id)).map((a) => a.chain.name);
    if (missing.length) {
      return { ...base, outcome: 'cannot_say', title: 'I can\'t say', why: `${missing.join(' and ')} didn't answer just now, so I can't tell. On the chains that did answer I found no signature of this account. Try again in a minute.`, evidence: [] };
    }
    return {
      ...base, outcome: 'not_seen', title: 'I haven\'t seen the public key',
      why: 'I found no signature of this account where I looked. That is not proof that there is none: a transaction count of 0 only says that the account never sent a transaction itself.',
      evidence: read_.map((a) => ({ what: `0 transactions sent on ${a.chain.name}`, where: `eth_getTransactionCount at block ${a.block}`, link: link(a) })),
    };
  }

  // The newest signed USDC payment of the last days on Base. null: the node didn't answer.
  async function payments(address, onBase) {
    if (KNOWN_PAYMENTS[address]) return KNOWN_PAYMENTS[address];
    if (!onBase) return null;
    for (let i = 0; i < LOG_TIMES; i++) {
      const to = onBase.block - i * LOG_SPAN;
      try {
        const { body } = await post(LOG_RPC, { jsonrpc: '2.0', id: 1, method: 'eth_getLogs', params: [{ address: onBase.chain.usdc, topics: [AUTHORIZATION_USED, `0x${word(address)}`], fromBlock: `0x${Math.max(0, to - LOG_SPAN + 1).toString(16)}`, toBlock: `0x${to.toString(16)}` }] });
        if (!Array.isArray(body?.result)) return null;
        const last = body.result.filter((l) => /^0x[0-9a-f]{64}$/i.test(l?.transactionHash) && isHex(l.blockNumber)).at(-1);
        if (last) return { tx: last.transactionHash, block: Number(BigInt(last.blockNumber)) };
      } catch { return null; }
    }
    return {};
  }

  // A contract has no key of its own. A Safe or a simple owned contract says who its owners are.
  async function onContract(address, contracts, base, link) {
    const first = contracts[0];
    const evidence = contracts.map((a) => ({ what: `a contract on ${a.chain.name}`, where: `eth_getCode at block ${a.block}`, link: link(a) }));
    const vault = vaultCode && contracts.find((a) => a.chain.id === 'eip155:196' && a.code === `0x363d3d373d3d3d363d73${vaultCode.slice(2).toLowerCase()}5af43d82803e903d91602b57fd5bf3`);
    if (vault) {
      return {
        ...base, outcome: 'split', title: 'Two keys: one post-quantum, one not',
        why: 'This is a Fizzl agent vault. The owner\'s key, which sets the limits and takes the money out, is an ML-DSA-65 key that X Layer checks itself. The agent\'s key, which pays within those limits, is an ordinary ECDSA key, and so are the transactions.',
        evidence: [{ what: 'the code of a Fizzl agent vault on X Layer', where: `eth_getCode at block ${vault.block}`, link: link(vault) }],
      };
    }
    const out = await ask(first.chain, [['eth_call', [{ to: address, data: '0xa0e67e2b' }, 'latest']], ['eth_call', [{ to: address, data: '0x8da5cb5b' }, 'latest']]]);
    const list = ownersFrom(out?.[0], out?.[1]).filter((o) => o !== address);
    const counts = list.length ? await ask(first.chain, list.flatMap((o) => [['eth_getTransactionCount', [o, 'latest']], ['eth_getCode', [o, 'latest']]])) : null;
    const owners = list.map((o, i) => {
      const code = counts?.[i * 2 + 1];
      const key = !counts || code === null ? 'unknown' : code !== '0x' && !code.toLowerCase().startsWith('0xef0100') ? 'contract' : count(counts[i * 2]) > 0n || code !== '0x' ? 'visible' : 'not_seen';
      return { address: o, key };
    });
    return {
      ...base, outcome: 'cannot_say', title: 'This is a contract: look at its owners',
      why: `A contract has no key of its own. What counts is who may move its money. ${owners.length ? `It names ${owners.length === 1 ? 'one owner' : `${owners.length} owners`}; below is whether I have seen a transaction of ${owners.length === 1 ? 'that one' : 'each'} on ${first.chain.name}.` : 'It doesn\'t say who that is in a way I can read, so check the keys that sign for it.'}`,
      evidence, ...(owners.length ? { owners, not_looked_at: ['those owners on other chains, and their signed payments and permits', 'other ways into this contract (modules, guardians, session keys)', 'other EVM chains'] } : {}),
    };
  }

  function onSolana(address) {
    const { isOffCurveAddress } = require('@solana/kit');
    if (isOffCurveAddress(address)) {
      return {
        chain: 'solana', outcome: 'cannot_say', title: 'This address has no key',
        why: 'It is a program address: a Solana program decides over it, not a key. What counts is who may tell that program what to do.',
        evidence: [{ what: 'the address is not a point on the Ed25519 curve', where: 'worked out from the address itself' }], looked_at: ['the address itself'], not_looked_at: ['the program and its owners'],
      };
    }
    return {
      chain: 'solana', outcome: 'visible', title: 'The public key is visible',
      why: 'On Solana the address is the public key. It is visible from the moment you share the address, whether or not you ever sent anything.',
      evidence: [{ what: 'the address is an Ed25519 public key', where: 'worked out from the address itself' }], looked_at: ['the address itself'], not_looked_at: [],
    };
  }

  function onStellar(address) {
    if (address[0] === 'C') {
      return {
        chain: 'stellar', outcome: 'cannot_say', title: 'This is a contract: look at its signers',
        why: 'A C… address is a contract without a key of its own. It can check a post-quantum signature since protocol 30, but whether this one does depends on its code.',
        evidence: [{ what: 'a contract address (C…)', where: 'the address itself' }], looked_at: ['the address itself'], not_looked_at: ['the contract\'s code and signers'],
      };
    }
    return {
      chain: 'stellar', outcome: 'visible', title: 'The public key is visible',
      why: 'On Stellar a G… address is the public key. It is visible from the moment you share the address. Other signers on the account are listed by their public key too.',
      evidence: [{ what: 'the address is an Ed25519 public key', where: 'worked out from the address itself' }], looked_at: ['the address itself'], not_looked_at: ['other signers on the account'],
    };
  }

  async function algorandAccount(address) {
    const { status, body } = await read(`${ALGORAND_INDEXER}/v2/accounts/${address}`, {}).catch(() => ({}));
    if (status === 404) return {};
    if (status !== 200 || !body?.account) throw new CheckError(502, 'chain_unreachable', 'Algorand didn\'t answer. Try again in a minute; this check did not count.');
    const { 'sig-type': sig = null, 'auth-addr': auth = null } = body.account;
    return { sig, auth: isAlgorandAddress(auth) && auth !== address ? auth : null, round: Number(body['current-round']) || null };
  }
  // An account that another one signs for: what kind of signature that other one put under its last transaction. The account's
  // own sig-type can still be that of the key it had before.
  async function algorandSigner(address, auth) {
    const { status, body } = await read(`${ALGORAND_INDEXER}/v2/transactions?address=${address}&address-role=sender&limit=1`, {}).catch(() => ({}));
    if (status !== 200 || !Array.isArray(body?.transactions)) throw new CheckError(502, 'chain_unreachable', 'Algorand didn\'t answer. Try again in a minute; this check did not count.');
    const last = body.transactions[0];
    return last?.['auth-addr'] === auth ? { pqsig: 'pqsig', sig: 'sig', multisig: 'msig', logicsig: 'lsig' }[Object.keys(last.signature ?? {})[0]] ?? null : null;
  }
  async function onAlgorand(address) {
    const own = await algorandAccount(address);
    const at = `the account at round ${own.round}`;
    const link = `https://allo.info/account/${address}`;
    const looked = { chain: 'algorand', looked_at: ['the account and how it signs, on Algorand mainnet'], not_looked_at: ['signatures that were never put on the chain'] };
    const handed = own.auth ? [{ what: `signing was handed over to ${own.auth}`, where: at, link }] : [];
    const kind = own.auth ? await algorandSigner(address, own.auth) ?? (await algorandAccount(own.auth)).sig : own.sig;
    if (kind === 'pqsig') {
      return {
        ...looked, outcome: 'post_quantum', title: 'This account signs with a post-quantum key',
        why: `${own.auth ? 'It handed its signing over to' : 'It is'} an account that signs with Falcon-1024. Its key is visible, and that is fine: a post-quantum signature is made to hold when the key is known. The network's own block signatures are still Ed25519.`,
        evidence: [...handed, { what: 'signs with Falcon-1024 (pqsig)', where: at, link }],
      };
    }
    if (kind === 'sig' || kind === 'msig') {
      return {
        ...looked, outcome: 'visible', title: kind === 'sig' ? 'The public key is visible' : 'The public keys are visible',
        why: kind === 'sig' ? 'On Algorand the address of an ordinary account is the public key.' : 'This is a multisig account that signed before. Its transactions show the public key of every signer.',
        evidence: [...handed, { what: kind === 'sig' ? 'signs with an ordinary Ed25519 key' : 'signs as a multisig', where: at, link }],
      };
    }
    return {
      ...looked, outcome: 'cannot_say', title: kind === 'lsig' ? 'This address has no key' : own.auth ? 'I can\'t say' : 'Most likely visible, but it never signed',
      why: kind === 'lsig' ? 'A small program (logic signature) decides over this account, not a key.' : own.auth ? 'It handed its signing over to another account, and that one hasn\'t signed anything yet. I can\'t see what kind of key it has.' : 'The address of an ordinary Algorand account is its public key. This one never signed anything, so I can\'t tell it apart from a multisig, a program or a Falcon account, whose address is not a key.',
      evidence: [...handed, { what: kind === 'lsig' ? 'signs with a logic signature' : own.auth ? 'no signature by that account yet' : own.round ? 'no signature by this account yet' : 'the account is not on the chain yet', where: own.round ? at : 'the indexer', link }],
    };
  }

  // An XRP Ledger account can swap its key and keep its address: a regular key, a list of signers, and the first (master) key
  // switched off. What counts is a key that may sign for it now.
  async function onXrpl(address) {
    const looked = { chain: 'xrpl', looked_at: [], not_looked_at: ['signatures that were never put on the ledger (payment channel claims)', 'the same key on another account'] };
    const link = `https://livenet.xrpl.org/accounts/${address}`;
    const info = await xrpl('account_info', { account: address, ledger_index: 'validated', signer_lists: true });
    if (info.missing) {
      return { ...looked, outcome: 'not_seen', title: 'I haven\'t seen the public key', why: 'This account is not on the ledger yet, so it never signed there.', evidence: [{ what: 'no such account on the XRP Ledger', where: 'account_info' }], looked_at: ['the account on the XRP Ledger'] };
    }
    const root = info.account_data ?? {};
    const signers = (info.signer_lists ?? root.signer_lists ?? []).flatMap((l) => l?.SignerEntries ?? []).map((e) => e?.SignerEntry?.Account);
    const swapped = info.account_flags?.disableMasterKey === true || (Number(root.Flags) & 0x00100000) !== 0;
    const current = new Set([swapped ? null : address, root.RegularKey, ...signers].filter(Boolean));
    let marker; let seen = 0; let own = 0; let ended = false;
    for (let page = 0; page < XRPL_PAGES && !ended; page++) {
      const r = await xrpl('account_tx', { account: address, ledger_index_min: -1, ledger_index_max: -1, forward: !swapped, limit: XRPL_PAGE, ...(marker ? { marker } : {}) });
      for (const t of Array.isArray(r.transactions) ? r.transactions : []) {
        const tx = t?.tx_json ?? t?.tx;
        seen++;
        if (!tx) continue;
        if (tx.Account === address) own++;
        // A regular key or a signer can show its key in a transaction of its own that touches this account.
        const keys = [tx.SigningPubKey, ...(Array.isArray(tx.Signers) ? tx.Signers.map((s) => s?.Signer?.SigningPubKey) : [])].filter((k) => /^[0-9A-F]{66}$/i.test(k) && current.has(xrplAddressOf(k)));
        if (!keys.length) continue;
        const hash = t.hash ?? tx.hash;
        return {
          ...looked, outcome: 'visible', title: keys.length > 1 ? 'The public keys are visible' : 'The public key is visible',
          why: 'An XRP Ledger address is a hash of the key, so receiving shows nothing. But every transaction carries the public key that signed it, and one here was signed with a key of this account.',
          evidence: [{ what: `a transaction signed with ${keys.length > 1 ? `${keys.length} of its keys` : 'a key that may sign for it now'}`, where: `ledger ${tx.ledger_index ?? t.ledger_index}`, ...(/^[0-9A-F]{64}$/i.test(hash) ? { tx: hash, link: `https://livenet.xrpl.org/transactions/${hash}` } : {}) }],
          looked_at: [`the account's transactions, ${swapped ? 'newest' : 'oldest'} first`, 'which keys may sign for it now'],
        };
      }
      marker = r.marker;
      ended = !marker;
    }
    const looked_at = [`${ended ? 'all' : `the ${swapped ? 'newest' : 'first'}`} ${seen} transactions of the account`, 'which keys may sign for it now'];
    const evidence = [{ what: `${seen} transaction${seen === 1 ? '' : 's'}, ${own ? 'none signed with a key that may sign for it now' : 'none sent by this account'}`, where: 'account_tx', link }];
    if (!ended) return { ...looked, outcome: 'cannot_say', title: 'I can\'t say', why: `I read ${seen} transactions and found no signature with a key of this account, but there are more than I read here.`, evidence, looked_at };
    return {
      ...looked, outcome: 'not_seen', title: 'I haven\'t seen the public key',
      why: `An XRP Ledger address is a hash of the key, and a key only shows in a transaction it signs. ${own ? 'This account changed its key, and the one that may sign for it now hasn\'t signed anything yet.' : 'This account has only received so far.'}`,
      evidence, looked_at,
    };
  }
  async function xrpl(method, params) {
    for (const url of XRPL_RPCS) {
      try {
        const { body } = await post(url, { method, params: [params] });
        const r = body?.result;
        if (r?.error === 'actNotFound') return { missing: true };
        if (method === 'account_info' ? r?.account_data?.Account === params.account : Array.isArray(r?.transactions)) return r;
      } catch { /* the next node */ }
    }
    throw new CheckError(502, 'chain_unreachable', 'The XRP Ledger didn\'t answer. Try again in a minute; this check did not count.');
  }

  async function onConcordium(address) {
    const { status, body } = await read(`${CONCORDIUM_PROXY}/v0/accBalance/${address}`, {}).catch(() => ({}));
    if (status !== 200 || !body) throw new CheckError(502, 'chain_unreachable', 'Concordium didn\'t answer. Try again in a minute; this check did not count.');
    const base = { chain: 'concordium', looked_at: ['the account on Concordium mainnet'], not_looked_at: [] };
    if (!Number.isInteger(body.finalizedBalance?.accountIndex)) {
      return { ...base, outcome: 'cannot_say', title: 'No such account on mainnet', why: 'A Concordium account is made on chain before it can receive, with its public keys. This address has no account on mainnet, so it may be a testnet address.', evidence: [] };
    }
    return {
      ...base, outcome: 'visible', title: 'The public keys are visible',
      why: 'A Concordium account is made on chain with its public keys in it. Anyone can read them from the account, whether or not it ever sent anything. The address itself is not the key.',
      evidence: [{ what: `account number ${body.finalizedBalance.accountIndex} exists`, where: 'Concordium mainnet', link: `https://ccdexplorer.io/mainnet/account/${address}` }],
    };
  }

  const readers = { evm: onEvm, solana: onSolana, stellar: onStellar, algorand: onAlgorand, xrpl: onXrpl, concordium: onConcordium };
  return {
    async check(value) {
      const { error, address, chain } = validateAddress(value);
      if (error) throw new CheckError(400, 'bad_address', error);
      const out = await readers[chain](address);
      return { address, ...out, today: TODAY[chain], checked_at: now().toISOString() };
    },
  };
}

// The addresses in the answers of getOwners() (address[]) and owner() (address), at most ten.
function ownersFrom(many, one) {
  const at = (hex, i) => {
    const w = hex.slice(2 + i * 64, 2 + (i + 1) * 64);
    return /^0{24}[0-9a-f]{40}$/i.test(w) && !/^0+$/.test(w) ? `0x${w.slice(24).toLowerCase()}` : null;
  };
  if (isHex(many) && many.length >= 2 + 3 * 64 && BigInt(many.slice(0, 66)) === 32n) {
    const n = Number(BigInt(`0x${many.slice(66, 130)}`));
    if (n >= 1 && n <= 1000 && many.length >= 2 + (2 + n) * 64) {
      const list = Array.from({ length: Math.min(n, 10) }, (_, i) => at(many, i + 2));
      if (list.every(Boolean)) return list;
    }
  }
  const single = isHex(one) && one.length === 66 ? at(one, 0) : null;
  return single ? [single] : [];
}

// The two routes: POST /api/quantum-check for the page (the address stays out of the request logs) and
// GET /api/v1/quantum-check?address= for agents and scripts. Free, with a number of checks per visitor a day and one for
// everyone together. A slot is taken before the reading starts and handed back when a chain doesn't answer.
const RUNNING_MAX = 4;
function quantumCheckRoute({ check, perVisitor, perDay, visitorOf }) {
  let running = 0;
  return async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const { error, address } = validateAddress(req.method === 'GET' ? req.query.address : req.body?.address);
    if (error) return res.status(400).json({ error: 'bad_address', message: error });
    if (!perVisitor.perDay || !perDay.perDay) return res.status(503).json({ error: 'off', message: 'The quantum check is switched off here right now.' });
    const key = await visitorOf(req);
    const mine = perVisitor.take(key);
    if (mine === null) return res.set('Retry-After', String(perVisitor.retryAfterSeconds(key))).status(429).json({ error: 'free_limit', message: `You used your ${perVisitor.perDay} free checks for today. Come back tomorrow.`, free_left: 0 });
    const all = perDay.take('all');
    const giveBack = () => { perVisitor.give(key, mine); if (all !== null) perDay.give('all', all); };
    if (all === null) {
      giveBack();
      return res.set('Retry-After', String(perDay.retryAfterSeconds('all'))).status(429).json({ error: 'free_limit_all', message: 'The free checks for today are used up, for everyone. Come back tomorrow.', free_left: perVisitor.left(key) });
    }
    if (running >= RUNNING_MAX) {
      giveBack();
      return res.set('Retry-After', '10').status(503).json({ error: 'busy', message: 'Too many checks are running right now. Try again in a few seconds.' });
    }
    running++;
    try {
      const out = await check(address);
      res.json({ ...out, free_left: perVisitor.left(key) });
    } catch (err) {
      giveBack();
      const known = err instanceof CheckError;
      if (!known) console.warn(`[quantum-check] ${err.message}`);
      res.status(known ? err.statusCode : 502).json({ error: known ? err.code : 'check_failed', message: known ? err.message : 'The check failed. Try again in a minute; this check did not count.' });
    } finally { running--; }
  };
}

module.exports = { createQuantumCheck, quantumCheckRoute, validateAddress, chainOf, isConcordiumAddress, xrplAddressOf, CheckError, TODAY, EVM };
