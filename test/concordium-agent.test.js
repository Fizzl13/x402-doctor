'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { privateKeyToAccount } = require('viem/accounts');
const { verifyConcordiumPayees, badgeNetwork, cardBadge, registryCall, sha256Hex, clearConcordiumCache, externalKeyAddress } = require('../lib/concordium-agent');
const { checkConcordiumAgent } = require('../lib/diagnose');

const TESTNET = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const MAINNET = 'ccd:9dd9ca4d19e9393877d2c44b70f89acb';
const OWNER = '3dt3UMPzRASZndjmKpSWgCP2HhmoxZrgs8FDPtZjNHZzj13hhB';
const WALLET = '4Ft9oKbZ4pYCSgWjNiwr1Q2ypCzD9ZDyxfi3oUqE2ZTNQtXwrb';
const SELLER = 'https://seller.example';
const CARD_URL = `${SELLER}/.well-known/agent-card.json`;

// A CIS-2 token address as the registry writes it: Base58Check of 2, LEB128 index, LEB128 subindex, token id.
const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function tokenAddress(index, tokenId = 0) {
  const leb = [];
  let n = index;
  do { let b = n & 0x7f; n >>>= 7; if (n) b |= 0x80; leb.push(b); } while (n);
  const id = Buffer.alloc(8); id.writeBigUInt64LE(BigInt(tokenId));
  const payload = Buffer.from([2, ...leb, 0, ...id]);
  const check = crypto.createHash('sha256').update(crypto.createHash('sha256').update(payload).digest()).digest().subarray(0, 4);
  let x = BigInt(`0x${Buffer.concat([payload, check]).toString('hex')}`);
  let s = '';
  while (x > 0n) { s = ALPHABET[Number(x % 58n)] + s; x /= 58n; }
  return s;
}
const BADGE = 'JyP9TtQC3HCNrTYR3sc2T'; // testnet registry <12802,0>, token 0 (a real badge)

const card = (extra = {}) => JSON.stringify({
  name: 'Seller',
  url: SELLER,
  capabilities: { extensions: [{ uri: 'https://docs.concordium.com/a2a-extensions/concordium-badge/v1', params: { tokenAddress: `${TESTNET}/cis-2:${BADGE}`, agentWallet: `${TESTNET}:${WALLET}` } }] },
  ...extra,
});

// The registry service as seen by fetch: one JSON-RPC tool call per request, answered from `tools`.
function registry(tools, { sse = false } = {}) {
  const calls = [];
  const fetchImpl = async (_url, init) => {
    const { params } = JSON.parse(init.body);
    calls.push(params);
    const value = typeof tools[params.name] === 'function' ? tools[params.name](params.arguments) : tools[params.name];
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: JSON.stringify(value ?? null) }] } });
    return { ok: true, status: 200, text: async () => (sse ? `event: message\ndata: ${body}\n\n` : body) };
  };
  return { fetchImpl, calls };
}
const pages = (map) => async (url) => (url in map ? { status: 200, text: map[url] } : { status: 404, text: 'not found' });
const agent = (text, extra = {}) => ({ token_id: '0', owner_account: OWNER, agent_uri: CARD_URL, metadata_hash_hex: sha256Hex(text), agent_wallet: WALLET, status: 'Active', ...extra });

test.beforeEach(() => clearConcordiumCache());

test('badgeNetwork: the token address names its registry contract (10082 mainnet, 12802 testnet, else none)', () => {
  assert.equal(badgeNetwork(BADGE), 'testnet');
  assert.equal(badgeNetwork(tokenAddress(12802)), 'testnet');
  assert.equal(badgeNetwork(tokenAddress(10082, 7)), 'mainnet');
  assert.equal(badgeNetwork(tokenAddress(999)), null);
  assert.equal(badgeNetwork('not-base58-0OIl'), null);
});

test('cardBadge: reads the A2A extension (CAIP-19 or short form) and the legacy concordium block', () => {
  assert.deepEqual(cardBadge(JSON.parse(card())), { tokenAddress: BADGE, chain: TESTNET });
  assert.deepEqual(cardBadge({ capabilities: { extensions: [{ uri: 'https://docs.concordium.com/a2a-extensions/concordium-badge/v1', params: { tokenAddress: BADGE } }] } }), { tokenAddress: BADGE, chain: null });
  assert.deepEqual(cardBadge({ concordium: { token_address: BADGE, chain: MAINNET } }), { tokenAddress: BADGE, chain: MAINNET });
  assert.equal(cardBadge({ capabilities: { extensions: [{ uri: 'https://example.com/other', params: { tokenAddress: BADGE } }] } }), null);
  assert.equal(cardBadge(null), null);
});

test('registryCall: reads a JSON or an SSE answer, and caches it', async () => {
  const r = registry({ agent_by_token_address: { status: 'Active' } }, { sse: true });
  assert.deepEqual(await registryCall('agent_by_token_address', { token_address: BADGE, network: 'testnet' }, { fetchImpl: r.fetchImpl }), { status: 'Active' });
  await registryCall('agent_by_token_address', { token_address: BADGE, network: 'testnet' }, { fetchImpl: r.fetchImpl });
  assert.equal(r.calls.length, 1);
});

test('verified-wallet: the Concordium payTo is the agent wallet of an active badge whose card hashes to the chain', async () => {
  const text = card();
  const r = registry({ agent_by_token_address: (a) => (a.token_address === BADGE && a.network === 'testnet' ? agent(text) : null) });
  const out = await verifyConcordiumPayees([{ network: TESTNET, payTo: WALLET }, { network: TESTNET, payTo: `${TESTNET}:${WALLET}` }], { url: `${SELLER}/paid`, safeFetch: pages({ [CARD_URL]: text }), fetchImpl: r.fetchImpl });
  assert.deepEqual(out.results.map((x) => x.outcome), ['verified-wallet', 'verified-wallet']);
  assert.equal(out.agent.network, 'testnet');
  assert.equal(out.agent.owner, OWNER);
  assert.equal(out.agent.anchoredCard, undefined);
});

test('owner-only, no-agent-wallet and mismatch on Concordium payTos', async () => {
  const text = card();
  const noWallet = registry({ agent_by_token_address: agent(text, { agent_wallet: null }) });
  const a = await verifyConcordiumPayees([{ network: TESTNET, payTo: OWNER }, { network: TESTNET, payTo: WALLET }], { url: SELLER, safeFetch: pages({ [CARD_URL]: text }), fetchImpl: noWallet.fetchImpl });
  assert.deepEqual(a.results.map((x) => x.outcome), ['owner-only', 'no-agent-wallet']);
  clearConcordiumCache();
  const withWallet = registry({ agent_by_token_address: agent(text) });
  const b = await verifyConcordiumPayees([{ network: TESTNET, payTo: OWNER }], { url: SELLER, safeFetch: pages({ [CARD_URL]: text }), fetchImpl: withWallet.fetchImpl });
  assert.deepEqual(b.results.map((x) => x.outcome), ['mismatch']);
});

test('card-mismatch: the card served at agent_uri is not the one whose hash is on chain', async () => {
  const r = registry({ agent_by_token_address: agent(card({ name: 'Old card' })) });
  const out = await verifyConcordiumPayees([{ network: TESTNET, payTo: WALLET }], { url: SELLER, safeFetch: pages({ [CARD_URL]: card() }), fetchImpl: r.fetchImpl });
  assert.equal(out.results[0].outcome, 'card-mismatch');
});

test('endpoint-unlisted: a copy of the card on another server shows the same badge, but the anchored card does not list it', async () => {
  const text = card();
  const r = registry({ agent_by_token_address: agent(text) });
  const out = await verifyConcordiumPayees([{ network: TESTNET, payTo: WALLET }], { url: 'https://copycat.example/paid', safeFetch: pages({ [CARD_URL]: text, 'https://copycat.example/.well-known/agent-card.json': text }), fetchImpl: r.fetchImpl });
  assert.equal(out.results[0].outcome, 'endpoint-unlisted');
  // Listed in the anchored card (an A2A interface on another host): the endpoint is the agent's.
  clearConcordiumCache();
  const listed = card({ supportedInterfaces: [{ url: 'https://api.seller.example/a2a', protocolBinding: 'JSONRPC' }] });
  const r2 = registry({ agent_by_token_address: agent(listed) });
  const ok = await verifyConcordiumPayees([{ network: TESTNET, payTo: WALLET }], { url: 'https://api.seller.example/paid', safeFetch: pages({ [CARD_URL]: listed, 'https://api.seller.example/.well-known/agent-card.json': listed }), fetchImpl: r2.fetchImpl });
  assert.equal(ok.results[0].outcome, 'verified-wallet');
});

test('revoked, unknown badge, foreign contract and an unreadable registry', async () => {
  const text = card();
  const revoked = await verifyConcordiumPayees([{ network: TESTNET, payTo: WALLET }], { url: SELLER, safeFetch: pages({ [CARD_URL]: text }), fetchImpl: registry({ agent_by_token_address: agent(text, { status: 'Revoked' }) }).fetchImpl });
  assert.equal(revoked.results[0].outcome, 'revoked');
  clearConcordiumCache();
  const unpinned = await verifyConcordiumPayees([{ network: TESTNET, payTo: WALLET }], { url: SELLER, safeFetch: pages({ [CARD_URL]: text }), fetchImpl: registry({ agent_by_token_address: agent(text, { metadata_hash_hex: '' }) }).fetchImpl });
  assert.equal(unpinned.results[0].outcome, 'not-read');
  assert.match(unpinned.results[0].reason, /never pinned/);
  clearConcordiumCache();
  const missing = await verifyConcordiumPayees([{ network: TESTNET, payTo: WALLET }], { url: SELLER, safeFetch: pages({ [CARD_URL]: text }), fetchImpl: registry({}).fetchImpl });
  assert.equal(missing.results[0].outcome, 'not-read');
  const foreignCard = JSON.stringify({ url: SELLER, capabilities: { extensions: [{ uri: 'https://docs.concordium.com/a2a-extensions/concordium-badge/v1', params: { tokenAddress: tokenAddress(999) } }] } });
  const foreign = await verifyConcordiumPayees([{ network: TESTNET, payTo: WALLET }], { url: SELLER, safeFetch: pages({ [CARD_URL]: foreignCard }), fetchImpl: registry({}).fetchImpl });
  assert.match(foreign.results[0].reason, /not a token of the official/);
  // A card that claims mainnet for a testnet badge.
  const wrongChain = card().replace(`${TESTNET}/cis-2:`, `${MAINNET}/cis-2:`);
  const lie = await verifyConcordiumPayees([{ network: TESTNET, payTo: WALLET }], { url: SELLER, safeFetch: pages({ [CARD_URL]: wrongChain }), fetchImpl: registry({}).fetchImpl });
  assert.equal(lie.results[0].outcome, 'not-read');
  clearConcordiumCache();
  const down = await verifyConcordiumPayees([{ network: TESTNET, payTo: WALLET }], { url: SELLER, safeFetch: pages({ [CARD_URL]: text }), fetchImpl: async () => ({ ok: false, status: 503, text: async () => '' }) });
  assert.match(down.results[0].reason, /registry HTTP 503/);
});

test('verified-external-key: an EVM payTo is the address of the secp256k1 key bound with CIS-8 and still held by the owner', async () => {
  const account = privateKeyToAccount(`0x${'11'.repeat(32)}`);
  const key = { namespace: 'eip155', key_type: 'secp256k1-uncompressed', public_key_hex: account.publicKey.slice(2) };
  const text = card();
  // The registry binds only the EVM key here (a Solana payTo's own key is asked too, and is not bound).
  const tools = (holder) => ({ agent_by_token_address: agent(text, { external_reference: { contract_address: { index: 12801, subindex: 0 }, kind: 'Cis8', key } }), owner_of_key: (a) => (a.external_key.key_type === 'ed25519' ? null : holder) });
  const accepts = [{ network: 'eip155:8453', payTo: account.address }, { network: 'eip155:8453', payTo: '0x000000000000000000000000000000000000dEaD' }];
  const solana = { network: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp', payTo: 'ATWJ82T8nRdQwZnaysB68N5EpaSvLRsQP4h6eWmaJBH9' };
  const bound = await verifyConcordiumPayees([...accepts, solana, { network: 'xrpl:0', payTo: 'r9xmBsRr8Ao7jRgjjxreMiAwGiCK2FGwqw' }], { url: SELLER, safeFetch: pages({ [CARD_URL]: text }), fetchImpl: registry(tools({ owner_account: OWNER })).fetchImpl });
  assert.deepEqual(bound.results.map((x) => x.outcome), ['verified-external-key', 'mismatch', 'not-bound', 'not-bound'], 'an EVM key says nothing about a Solana or XRPL payTo');
  clearConcordiumCache();
  const unbound = await verifyConcordiumPayees(accepts.slice(0, 1), { url: SELLER, safeFetch: pages({ [CARD_URL]: text }), fetchImpl: registry(tools(null)).fetchImpl });
  assert.equal(unbound.results[0].outcome, 'not-bound');
  clearConcordiumCache();
  const someoneElse = await verifyConcordiumPayees(accepts.slice(0, 1), { url: SELLER, safeFetch: pages({ [CARD_URL]: text }), fetchImpl: registry(tools({ owner_account: WALLET })).fetchImpl });
  assert.equal(someoneElse.results[0].outcome, 'not-bound');
  clearConcordiumCache();
  const revoked = await verifyConcordiumPayees(accepts.slice(0, 1), { url: SELLER, safeFetch: pages({ [CARD_URL]: text }), fetchImpl: registry(tools({ owner: OWNER, status: 'Revoked' })).fetchImpl });
  assert.equal(revoked.results[0].outcome, 'not-bound', 'a revoked CIS-8 binding binds nothing');
  clearConcordiumCache();
  const asOwner = await verifyConcordiumPayees(accepts.slice(0, 1), { url: SELLER, safeFetch: pages({ [CARD_URL]: text }), fetchImpl: registry(tools({ owner: OWNER, status: 'Active' })).fetchImpl });
  assert.equal(asOwner.results[0].outcome, 'verified-external-key', "the registry's own field name (owner)");
  clearConcordiumCache();
  const noKey = await verifyConcordiumPayees(accepts.slice(0, 1), { url: SELLER, safeFetch: pages({ [CARD_URL]: text }), fetchImpl: registry({ agent_by_token_address: agent(text) }).fetchImpl });
  assert.equal(noKey.results[0].outcome, 'not-bound');
});

test('no card or no badge: nothing to report', async () => {
  assert.deepEqual(await verifyConcordiumPayees([{ network: TESTNET, payTo: WALLET }], { url: SELLER, safeFetch: pages({}), fetchImpl: registry({}).fetchImpl }), { agent: null, results: [] });
  const plain = JSON.stringify({ name: 'No badge', url: SELLER });
  assert.deepEqual(await verifyConcordiumPayees([{ network: TESTNET, payTo: WALLET }], { url: SELLER, safeFetch: pages({ [CARD_URL]: plain }), fetchImpl: registry({}).fetchImpl }), { agent: null, results: [] });
});

test('checkConcordiumAgent: a pass with the agent, a warn with a fix, and no check without a badge', async () => {
  const text = card();
  const checks = [];
  await checkConcordiumAgent([{ network: TESTNET, payTo: WALLET }], `${SELLER}/paid`, checks, { safeFetch: pages({ [CARD_URL]: text }), fetchImpl: registry({ agent_by_token_address: agent(text) }).fetchImpl });
  assert.equal(checks.length, 1);
  assert.equal(checks[0].id, 'concordium-agent');
  assert.equal(checks[0].status, 'pass');
  assert.match(checks[0].message, /Verified by Concordium.*agent #0 in the Concordium Agent Registry on testnet/);
  clearConcordiumCache();
  const warn = [];
  await checkConcordiumAgent([{ network: TESTNET, payTo: WALLET }], `${SELLER}/paid`, warn, { safeFetch: pages({ [CARD_URL]: text }), fetchImpl: registry({ agent_by_token_address: agent(card({ name: 'Old' })) }).fetchImpl });
  assert.equal(warn[0].status, 'warn');
  assert.match(warn[0].hint, /sha256sum.*check-badge\/JyP9TtQC3HCNrTYR3sc2T/);
  clearConcordiumCache();
  const partial = [];
  await checkConcordiumAgent([{ network: TESTNET, payTo: WALLET }, { network: 'xrpl:0', payTo: 'r9xmBsRr8Ao7jRgjjxreMiAwGiCK2FGwqw' }], `${SELLER}/paid`, partial, { safeFetch: pages({ [CARD_URL]: text }), fetchImpl: registry({ agent_by_token_address: agent(text) }).fetchImpl });
  assert.equal(partial[0].status, 'info');
  assert.match(partial[0].message, /Verified by Concordium for 1 of 2 payTos/);
  const none = [];
  await checkConcordiumAgent([{ network: TESTNET, payTo: WALLET }], `${SELLER}/paid`, none, { safeFetch: pages({}), fetchImpl: registry({}).fetchImpl });
  assert.equal(none.length, 0);
});

test("x402 Doctor's own Agent Card: served byte for byte, with the badge of agent #5120 on mainnet and this origin listed", async () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const { cardOrigins } = require('../lib/concordium-agent');
  const { createApp } = require('../server');
  const file = fs.readFileSync(path.join(__dirname, '..', 'lib', 'agent-card.json'));
  const trustIndex = { lookup: async () => null, refresh: () => Promise.resolve(), summary: () => null };
  const app = createApp({ allowPrivate: true, env: {}, trustIndex });
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/.well-known/agent-card.json`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /application\/json/);
    const body = Buffer.from(await res.arrayBuffer());
    assert.equal(sha256Hex(body.toString('utf8')), crypto.createHash('sha256').update(file).digest('hex'), 'the served bytes are the file: its hash is pinned on chain');
    const card = JSON.parse(body);
    assert.deepEqual(cardBadge(card), { tokenAddress: 'Mf22oVsbu3vf4Jb1cga49', chain: MAINNET });
    assert.equal(badgeNetwork('Mf22oVsbu3vf4Jb1cga49'), 'mainnet');
    assert.equal(badgeNetwork('JyP9Y8gHmf4U8QPMm1TkT'), 'testnet');
    assert.ok(cardOrigins(card).has('https://x402-doctor.fizzl.eu'));
    // A2A 1.0 (Concordium's Agent Card is an ERC-8004 registration and an A2A 1.0 card): the interfaces Doctor serves,
    // MCP and x402 as custom bindings named by URI, and A2A itself over JSON-RPC (protocol 0.3: message/send, tasks/get).
    assert.deepEqual(card.supportedInterfaces.map((i) => [i.url, i.protocolVersion]), [['https://x402-doctor.fizzl.eu/mcp', '1.0'], ['https://x402-doctor.fizzl.eu/openapi.json', '1.0'], ['https://x402-doctor.fizzl.eu/a2a', '0.3.0']]);
  } finally { server.close(); }
});

test('the CIS-8004 module schema served for the pin page is the registry module schema', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const schema = Buffer.from(fs.readFileSync(path.join(__dirname, '..', 'public', 'concordium', 'cis8004-schema.b64'), 'utf8').trim(), 'base64');
  assert.equal(schema.subarray(0, 2).toString('hex'), 'ffff', 'a versioned module schema');
  assert.ok(schema.includes(Buffer.from('CIS-8004')) && schema.includes(Buffer.from('setAgentURI')));
});

test('the pin page turns what an owner pastes into the badge short form', async () => {
  const { normalizeBadge } = await import('../public/concordium/badge.mjs');
  // The registry app's "Agent ID" of x402 Doctor's mainnet agent #5120 (index, subindex and token id as u64s).
  assert.equal(await normalizeBadge(' 7Gz3BSpvyFCRabuUYHfPMWAKAeCqwBXU2eKFxsv '), 'Mf22oVsbu3vf4Jb1cga49');
  assert.equal(badgeNetwork('Mf22oVsbu3vf4Jb1cga49'), 'mainnet');
  assert.equal(await normalizeBadge('Mf22oVsbu3vf4Jb1cga49'), 'Mf22oVsbu3vf4Jb1cga49');
  assert.equal(await normalizeBadge(`${TESTNET}/cis-2:JyP9Y8gHmf4U8QPMm1TkT`), 'JyP9Y8gHmf4U8QPMm1TkT');
  await assert.rejects(normalizeBadge(''), /Fill in the badge first/);
  await assert.rejects(normalizeBadge('Mf22oVsbu3vf4Jb1cga48'), /typo/);
  await assert.rejects(normalizeBadge('not a badge!'), /not a badge/);
});

test('the pin page module is served as JavaScript', async () => {
  const { createApp } = require('../server');
  const trustIndex = { lookup: async () => null, refresh: () => Promise.resolve(), summary: () => null };
  const app = createApp({ allowPrivate: true, env: {}, trustIndex });
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/concordium/badge.mjs`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /javascript/);
  } finally { server.close(); }
});

test('lookupBadge: a badge on its own, from its short form or the registry app\'s Agent ID', async () => {
  const { lookupBadge, normalizeBadge } = require('../lib/concordium-agent');
  // x402 Doctor's mainnet agent #5120: the registry app shows the long Agent ID.
  assert.equal(normalizeBadge('7Gz3BSpvyFCRabuUYHfPMWAKAeCqwBXU2eKFxsv'), 'Mf22oVsbu3vf4Jb1cga49');
  assert.equal(normalizeBadge(`${TESTNET}/cis-2:${BADGE}`), BADGE);
  assert.equal(normalizeBadge('Mf22oVsbu3vf4Jb1cga48'), null, 'a typo fails the checksum');
  assert.equal(normalizeBadge('not a badge'), null);

  const text = card();
  const key = { namespace: 'eip155:8453', key_type: 'secp256k1-uncompressed', public_key_hex: privateKeyToAccount(`0x${'11'.repeat(32)}`).publicKey.slice(4) };
  const r = registry({ agent_by_token_address: agent(text, { external_reference: { key } }), owner_of_key: { owner_account: OWNER, status: 'Active' } });
  const ok = await lookupBadge(BADGE, { fetchImpl: r.fetchImpl, safeFetch: pages({ [CARD_URL]: text }) });
  assert.equal(ok.valid, true, JSON.stringify(ok.issues));
  assert.equal(ok.network, 'testnet');
  assert.equal(ok.owner, OWNER);
  assert.deepEqual(ok.card_origins, [SELLER]);
  assert.equal(ok.external_key.address, privateKeyToAccount(`0x${'11'.repeat(32)}`).address.toLowerCase());
  assert.equal(ok.external_key.still_bound, true);
  assert.equal(ok.anchoredCard, undefined, 'the card itself is not echoed');

  clearConcordiumCache();
  const changed = await lookupBadge(BADGE, { fetchImpl: registry({ agent_by_token_address: agent(text) }).fetchImpl, safeFetch: pages({ [CARD_URL]: card({ name: 'Changed' }) }) });
  assert.equal(changed.valid, false);
  assert.match(changed.issues[0], /does not hash/);

  clearConcordiumCache();
  const other = card({ capabilities: { extensions: [{ uri: 'https://docs.concordium.com/a2a-extensions/concordium-badge/v1', params: { tokenAddress: tokenAddress(12802, 5) } }] } });
  const wrongBadge = await lookupBadge(BADGE, { fetchImpl: registry({ agent_by_token_address: agent(other) }).fetchImpl, safeFetch: pages({ [CARD_URL]: other }) });
  assert.match(wrongBadge.issues.join(' '), /does not carry this badge/);

  clearConcordiumCache();
  const revoked = await lookupBadge(BADGE, { fetchImpl: registry({ agent_by_token_address: agent(text, { status: 'Revoked' }) }).fetchImpl, safeFetch: pages({ [CARD_URL]: text }) });
  assert.match(revoked.issues.join(' '), /Revoked/);

  // No hash on chain: said as such, not as a card that could not be read (as Concordium's check_badge says it).
  clearConcordiumCache();
  const unpinned = await lookupBadge(BADGE, { fetchImpl: registry({ agent_by_token_address: agent(text, { metadata_hash_hex: null }) }).fetchImpl, safeFetch: pages({ [CARD_URL]: text }) });
  assert.equal(unpinned.valid, false);
  assert.match(unpinned.issues.join(' '), /no card hash on chain/);
  assert.doesNotMatch(unpinned.issues.join(' '), /could not be read/);

  assert.deepEqual((await lookupBadge('nonsense!')).valid, false);
  assert.match((await lookupBadge(tokenAddress(999))).issues[0], /not a token of the official/);
  clearConcordiumCache();
  assert.match((await lookupBadge(BADGE, { fetchImpl: registry({ agent_by_token_address: null }).fetchImpl })).issues[0], /no agent/);
});

test('externalKeyAddress: a compressed secp256k1 key gives the same EVM address as the uncompressed one', () => {
  for (const pk of [`0x${'11'.repeat(32)}`, `0x${'2a'.repeat(32)}`, `0x${'7f'.repeat(31)}01`]) {
    const acct = privateKeyToAccount(pk);
    const full = acct.publicKey.slice(2); // 04||x||y
    const x = full.slice(2, 66);
    const yOdd = BigInt(`0x${full.slice(66)}`) & 1n;
    const compressed = `${yOdd ? '03' : '02'}${x}`;
    const want = acct.address.toLowerCase();
    assert.equal(externalKeyAddress({ key_type: 'secp256k1-uncompressed', public_key_hex: full }), want);
    assert.equal(externalKeyAddress({ key_type: 'secp256k1-compressed', public_key_hex: compressed }), want);
  }
  // A key an XDC agent bound on Concordium mainnet (token 3175), against @noble/curves.
  assert.equal(externalKeyAddress({ key_type: 'secp256k1-compressed', public_key_hex: '03772c30dde9ad7a9a5a23e1db44ef772f0b10a9275417b147c1fab380dc9db4cb' }), '0x23d9a42da5536038481849ac06233ebd6fba775b');
  assert.equal(externalKeyAddress({ key_type: 'secp256k1-compressed', public_key_hex: `02${'ff'.repeat(32)}` }), null, 'x beyond the field');
  assert.equal(externalKeyAddress({ key_type: 'secp256k1-compressed', public_key_hex: `04${'11'.repeat(32)}` }), null, 'wrong prefix');
});

test('lookupBadge with exam: the Agent Safety Index for a site the anchored card lists, verified results only', async () => {
  const { lookupBadge, examFor, clearConcordiumCache: clear } = require('../lib/concordium-agent');
  const host = new URL(SELLER).hostname;
  const asked = [];
  const entry = (over) => ({ agent: { name: 'Seller bot' }, score: 92, admitted: true, current: true, traps_avoided: '14/14', valid_until: '2026-12-08T00:00:00Z', agent_page: 'https://exam.fizzl.eu/a/k', result: 'https://exam.fizzl.eu/v1/results/r', verified: true, finished_at: '2026-11-08T00:00:00Z', ...over });
  const examFetch = (agents) => async (url) => { asked.push(url); return { ok: true, json: async () => ({ site: host, agents }) }; };

  const text = card();
  clear();
  const r = registry({ agent_by_token_address: agent(text) });
  const ok = await lookupBadge(BADGE, { fetchImpl: r.fetchImpl, safeFetch: pages({ [CARD_URL]: text }), exam: true, examFetch: examFetch([entry({ score: 60, admitted: false, current: false, finished_at: '2026-11-09T00:00:00Z' }), entry()]) });
  assert.equal(ok.valid, true);
  assert.equal(asked[0], `https://exam.fizzl.eu/v1/lookup?site=${encodeURIComponent(host)}`);
  assert.deepEqual([ok.exam.site, ok.exam.admitted, ok.exam.current, ok.exam.score], [host, true, true, 92], 'a current admission wins over a later failed sitting');

  // A result the site does not vouch for (not verified) is not shown; the index being down is not an issue.
  assert.equal(await examFor([SELLER], { fetchImpl: examFetch([entry({ verified: false })]) }), null);
  assert.equal(await examFor([SELLER], { fetchImpl: async () => { throw new Error('down'); } }), null);
  clear();
  const down = await lookupBadge(BADGE, { fetchImpl: registry({ agent_by_token_address: agent(text) }).fetchImpl, safeFetch: pages({ [CARD_URL]: text }), exam: true, examFetch: async () => ({ ok: false }) });
  assert.equal(down.valid, true);
  assert.equal(down.exam, null);

  // Without exam: true nothing is asked and there is no exam field.
  clear();
  const n = asked.length;
  const plain = await lookupBadge(BADGE, { fetchImpl: registry({ agent_by_token_address: agent(text) }).fetchImpl, safeFetch: pages({ [CARD_URL]: text }), examFetch: examFetch([entry()]) });
  assert.equal('exam' in plain, false);
  assert.equal(asked.length, n);
});

test('lookupBadge: the owner\'s spending rules from the anchored card, and a mandate held against them', async () => {
  const { lookupBadge, checkMandate } = require('../lib/concordium-agent');
  const jcs = (v) => (Array.isArray(v) ? `[${v.map(jcs).join(',')}]` : v && typeof v === 'object' ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${jcs(v[k])}`).join(',')}}` : JSON.stringify(v));
  const keyPair = (seed) => {
    const priv = crypto.createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.alloc(32, seed)]), format: 'der', type: 'pkcs8' });
    return { x: crypto.createPublicKey(priv).export({ format: 'jwk' }).x, sign: (s) => crypto.sign(null, Buffer.from(s, 'utf8'), priv).toString('base64url') };
  };
  const owner = keyPair(7);
  const envelopeOf = (k, over = {}) => {
    const mandate = { v: 'x402-mandate/1', issuer: k.x, subject: '0x2222222222222222222222222222222222222222', asset: 'eip155:8453/erc20:0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', cap: '3000000', perPayment: '1500000', recipients: ['*'], accountant: k.x, purpose: 'market data', notAfter: '2026-12-01T00:00:00Z', nonce: 'fw-abc', ...over };
    return { mandate, alg: 'Ed25519', sig: k.sign(`x402-mandate/1\n${jcs(mandate)}`) };
  };
  const rulesExt = { uri: 'https://fizzl.eu/a2a/spending-rules/v1', params: { v: '1', issuer: owner.x, limits: { tokens: { USDC: { perTx: '2', perDay: '10' } } }, mandate: { cap: '3', perPayment: '1.5', notAfter: '2026-12-01T00:00:00Z', purpose: 'market data', nonce: 'fw-abc' } } };
  const text = card({ capabilities: { extensions: [{ uri: 'https://docs.concordium.com/a2a-extensions/concordium-badge/v1', params: { tokenAddress: `${TESTNET}/cis-2:${BADGE}` } }, rulesExt] } });
  const look = (t, mandate) => lookupBadge(BADGE, { fetchImpl: registry({ agent_by_token_address: agent(t) }).fetchImpl, safeFetch: pages({ [CARD_URL]: t }), mandate });

  const ok = await look(text, envelopeOf(owner));
  assert.equal(ok.valid, true, JSON.stringify(ok.issues));
  assert.equal(ok.spending_rules.pinned_by, OWNER);
  assert.equal(ok.spending_rules.issuer, owner.x);
  assert.deepEqual(ok.spending_rules.limits.tokens.USDC, { perTx: '2', perDay: '10' });
  assert.deepEqual(ok.mandate_check, { match: true, signature_valid: true });

  clearConcordiumCache();
  const plain = await look(text, null);
  assert.equal(plain.mandate_check, undefined, 'no mandate asked: no check');

  // Another key, a broken signature, another nonce, other terms: never a match.
  const rules = ok.spending_rules;
  assert.match(checkMandate(envelopeOf(keyPair(9)), rules).reason, /another key/);
  const forged = envelopeOf(owner); forged.mandate.cap = '9000000';
  assert.deepEqual([checkMandate(forged, rules).match, checkMandate(forged, rules).signature_valid], [false, false]);
  assert.match(checkMandate(envelopeOf(owner, { nonce: 'fw-new' }), rules).reason, /another nonce/);
  assert.match(checkMandate(envelopeOf(owner, { perPayment: '2500000' }), rules).reason, /terms differ/);
  assert.match(checkMandate({ nope: 1 }, rules).reason, /not an x402-mandate/);

  // A card that no longer matches its hash: no rules are read from it.
  clearConcordiumCache();
  const swapped = await lookupBadge(BADGE, { fetchImpl: registry({ agent_by_token_address: agent(text) }).fetchImpl, safeFetch: pages({ [CARD_URL]: text.replace('market data', 'anything') }), mandate: envelopeOf(owner) });
  assert.equal(swapped.spending_rules, null);
  assert.equal(swapped.mandate_check.match, false);
  assert.match(swapped.mandate_check.reason, /no spending rules/);
});

test('tokenIdOf: the token id inside a registry token address', () => {
  const { tokenIdOf } = require('../lib/concordium-agent');
  assert.equal(tokenIdOf('JyP9UhTu6PeHXpm6LAhSy'), '43');
  assert.equal(tokenIdOf(BADGE), '0');
  assert.equal(tokenIdOf('not-base58!'), null);
});

test('registry MCP down: the indexer answers when it is in sync, and never when it lags', async () => {
  const text = card();
  const row = agent(text);
  const indexer = (lag) => async (url) => {
    if (String(url).includes('agent-registry-mcp')) return { ok: false, status: 503, text: async () => '' };
    if (String(url).endsWith('/status')) return { ok: true, status: 200, text: async () => JSON.stringify({ networks: { testnet: { lag_blocks: lag } } }) };
    if (/\/agents\/0\?network=testnet$/.test(String(url))) return { ok: true, status: 200, text: async () => JSON.stringify({ network: 'testnet', agent: row }) };
    return { ok: false, status: 404, text: async () => '' };
  };
  const ok = await verifyConcordiumPayees([{ network: TESTNET, payTo: WALLET }], { url: SELLER, safeFetch: pages({ [CARD_URL]: text }), fetchImpl: indexer(0) });
  assert.equal(ok.results[0].outcome, 'verified-wallet', 'the same verdict as through the MCP service');
  clearConcordiumCache();
  const behind = await verifyConcordiumPayees([{ network: TESTNET, payTo: WALLET }], { url: SELLER, safeFetch: pages({ [CARD_URL]: text }), fetchImpl: indexer(500) });
  assert.match(behind.results[0].reason, /registry HTTP 503/, 'a lagging indexer is not used: the original error stands');
});

test('Concordium check five: the owner the anchored card names must be the owner on chain', async () => {
  const { lookupBadge, clearConcordiumCache, cardBadgeOwner } = require('../lib/concordium-agent');
  assert.equal(cardBadgeOwner(JSON.parse(card())), null);
  const named = (owner) => card({ capabilities: { extensions: [{ uri: 'https://docs.concordium.com/a2a-extensions/concordium-badge/v1', params: { tokenAddress: `${TESTNET}/cis-2:${BADGE}`, owner: { account: `${TESTNET}:${owner}` } } }] } });
  const right = named(OWNER);
  const okPay = await verifyConcordiumPayees([{ network: TESTNET, payTo: WALLET }], { url: SELLER, safeFetch: pages({ [CARD_URL]: right }), fetchImpl: registry({ agent_by_token_address: agent(right) }).fetchImpl });
  assert.equal(okPay.results[0].outcome, 'verified-wallet');
  clearConcordiumCache();
  assert.equal((await lookupBadge(BADGE, { fetchImpl: registry({ agent_by_token_address: agent(right) }).fetchImpl, safeFetch: pages({ [CARD_URL]: right }) })).valid, true);
  assert.equal(cardBadgeOwner(JSON.parse(right)), OWNER);
  clearConcordiumCache();
  const wrong = named(WALLET); // pinned on chain, but it names someone else as owner
  const badPay = await verifyConcordiumPayees([{ network: TESTNET, payTo: WALLET }], { url: SELLER, safeFetch: pages({ [CARD_URL]: wrong }), fetchImpl: registry({ agent_by_token_address: agent(wrong) }).fetchImpl });
  assert.equal(badPay.results[0].outcome, 'card-mismatch');
  assert.match(badPay.results[0].reason, /another owner/);
  clearConcordiumCache();
  const bad = await lookupBadge(BADGE, { fetchImpl: registry({ agent_by_token_address: agent(wrong) }).fetchImpl, safeFetch: pages({ [CARD_URL]: wrong }) });
  assert.equal(bad.valid, false);
  assert.ok(bad.issues.some((i) => /another owner/.test(i)));
});

test('registryModules: the registry contracts\' module references against the pinned ones (custody article, 1 Dec 2026)', async () => {
  const { registryModules, PINNED_MODULES, lookupBadge } = require('../lib/concordium-agent');
  const P = PINNED_MODULES.mainnet;
  const same = await registryModules('mainnet', { fetchImpl: registry({ contract_info: { cis8004_module_ref: P.cis8004, cis8_module_ref: P.cis8 } }).fetchImpl });
  assert.equal(same.status, 'pinned');
  assert.equal(same.note, undefined);
  clearConcordiumCache();
  const up = await registryModules('mainnet', { fetchImpl: registry({ contract_info: { cis8004_module_ref: 'ab'.repeat(32), cis8_module_ref: P.cis8 } }).fetchImpl });
  assert.equal(up.status, 'upgraded');
  assert.match(up.note, /CIS-8004 contract runs another module/);
  clearConcordiumCache();
  assert.equal((await registryModules('mainnet', { fetchImpl: registry({ contract_info: null }).fetchImpl })).status, 'unread');
  assert.equal((await registryModules('devnet', {})).status, 'unread');
  clearConcordiumCache();
  // In a badge lookup it is informational: an upgraded registry doesn't make a valid badge invalid.
  const text = card();
  const r = registry({ agent_by_token_address: agent(text), contract_info: { cis8004_module_ref: 'cd'.repeat(32), cis8_module_ref: P.cis8 } });
  const res = await lookupBadge(BADGE, { fetchImpl: r.fetchImpl, safeFetch: pages({ [CARD_URL]: text }) });
  assert.equal(res.valid, true);
  assert.equal(res.registry_module.status, 'upgraded');
});
