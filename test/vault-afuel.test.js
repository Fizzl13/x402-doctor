// An $AFUEL wallet linked to an agent vault on X Layer (lib/vault-afuel.js): who may link, unlink and use the free calls.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { privateKeyToAccount, generatePrivateKey } = require('viem/accounts');
const { createVaultAfuel, memoryLinkStore, redisLinkStore, linkMessage, agentMessage, DOMAIN } = require('../lib/vault-afuel');
const { createHolders, verifyEd25519 } = require('../lib/afuel-holders');

const kit = (f) => import(pathToFileURL(path.join(__dirname, '..', 'contracts', 'agent-vault', f)));
const CODE = require('../contracts/agent-vault/deployments.json').xlayer.code;
const VAULT = '0x00000000000000000000000000000000000000a1', OTHER = '0x00000000000000000000000000000000000000a2';
const T0 = Date.parse('2026-12-30T12:00:00.000Z');
const word = (v) => BigInt(v).toString(16).padStart(64, '0');

async function world() {
  const { ownerKey } = await kit('vault.mjs'), W = await kit('wallet.mjs');
  const owner = ownerKey(new Uint8Array(32).fill(1)), thief = ownerKey(new Uint8Array(32).fill(2)), agent = privateKeyToAccount(generatePrivateKey());
  const solana = () => { const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519'); return { address: W.base58(publicKey.export({ format: 'der', type: 'spki' }).subarray(-32)), sign: (m) => W.base58(crypto.sign(null, Buffer.from(m), privateKey)) }; };
  const wallet = solana(), stranger = solana();
  const chain = { reads: 0, asked: [], down: false, vaults: { [VAULT]: { agent: agent.address, perPayment: 10_000, perDay: 5, ownerHash: owner.hash }, [OTHER]: { agent: agent.address, perPayment: 10_000, perDay: 5, ownerHash: thief.hash } } };
  const clock = { now: T0 }, holdings = { [wallet.address]: 1_000_000n };
  const fetchImpl = async (url, o) => {
    const { method, params } = JSON.parse(o.body), ok = (result) => new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result }));
    if (method === 'getTokenAccountsByOwner') return ok({ value: [{ account: { data: { parsed: { info: { tokenAmount: { amount: String((holdings[params[0]] ?? 0n) * 1_000_000n) } } } } } }] });
    chain.reads++; chain.asked.push(url); if (chain.down === true || url === chain.down) throw new Error('down');
    if (chain.hold) await chain.hold(method);
    if (chain.says?.[method]) { const said = chain.says[method](params); if (said) return said; }
    if (method === 'eth_blockNumber') return ok('0x10');
    const v = chain.vaults[String(params[0].to ?? params[0]).toLowerCase()];
    if (method === 'eth_getCode') return ok(v ? `0x363d3d373d3d3d363d73${CODE.slice(2)}5af43d82803e903d91602b57fd5bf3` : '0x');
    return ok(params[0].data === '0x0ef15ce9' || params[0].data.length !== 10 ? '0x' : params[0].data === RULES ? `0x${[v.agent, 1, 2, v.perPayment, v.perDay, 172800].map(word).join('')}` : v.ownerHash);
  };
  const RULES = require('viem').toFunctionSelector('rules()');
  const store = memoryLinkStore(), links = createVaultAfuel({ env: {}, store, fetchImpl, now: () => clock.now });
  const holders = createHolders({ env: { AFUEL_PAYMENTS: 'on' }, fetchImpl, now: () => clock.now, vaults: links });
  // what the page sends
  const body = ({ vault = VAULT, by = owner, from = wallet, at = new Date(clock.now).toISOString(), unlink = false } = {}) => {
    const m = W.linkMessage({ vault, wallet: from?.address ?? null, at, unlink });
    return { vault, wallet: from?.address ?? null, at, unlink, ...(from?.sign ? { wallet_signature: from.sign(m) } : {}), ...(by ? W.ownerLinks(by, m) : {}) };
  };
  const headers = async (vault = VAULT, who = agent) => W.agentHeaders(who, vault, Math.floor(clock.now / 1000));
  return { fetchImpl, W, owner, thief, agent, wallet, stranger, chain, clock, holdings, store, links, holders, body, headers };
}
const code = (c, status) => (e) => { assert.equal(e.code, c, e.message); if (status) assert.equal(e.status, status); return true; };

test('the page and the server sign and check the same text, which can never be one for the vault\'s contract', async () => {
  const { W } = await world();
  for (const unlink of [false, true]) { const m = { vault: VAULT.toUpperCase().replace('0X', '0x'), wallet: 'abc', at: '2026-12-30T12:00:00.000Z', unlink }; assert.equal(W.linkMessage(m), linkMessage(m)); }
  const h = await W.agentHeaders({ signMessage: async ({ message }) => message }, VAULT, 7); assert.equal(h['x-vault-signature'], agentMessage(VAULT, 7));
  const { V } = W, asText = (hex) => Buffer.from(hex.slice(2), 'hex').toString('latin1');
  assert.ok(!asText(V.ownerMessage({ chainId: 196, vault: VAULT, nonce: 0, deadline: 1, action: `0x${'0'.repeat(64)}` })).startsWith(DOMAIN));
});

test('both owners link; then the vault\'s agent has the wallet\'s free calls, counted with the wallet\'s own', async () => {
  const w = await world();
  assert.deepEqual(await w.links.status(VAULT), { vault: VAULT, linked: false, now: '2026-12-30T12:00:00.000Z' });
  assert.equal((await w.holders.fromRequest({ headers: await w.headers() })).invalid, 'vault_not_linked');
  assert.deepEqual(await w.links.link(w.body()), { vault: VAULT, linked: true, since: '2026-12-30T12:00:00.000Z' });
  assert.deepEqual(await w.links.status(VAULT), { vault: VAULT, linked: true, since: '2026-12-30T12:00:00.000Z', now: '2026-12-30T12:00:00.000Z' }); // not which wallet
  const h = await w.holders.fromRequest({ headers: await w.headers() });
  assert.deepEqual([h.wallet, h.tier.name, h.freeLeft, h.vault], [w.wallet.address, 'gold', 500, VAULT]);

  const call = async (headers) => { const set = {}, req = { headers }; await w.holders.payWithHolding(() => 0.001)(req, { set: (k, v) => { set[k] = v; }, on() {}, once() {} }, () => {}); return { set, free: Boolean(req.fizzlCredits) }; };
  const first = await call(await w.headers()); assert.equal(first.free, true); assert.equal(first.set['x-afuel-free-remaining'], '499');
  const ts = Math.floor(w.clock.now / 1000), own = { 'x-wallet': w.wallet.address, 'x-wallet-timestamp': String(ts), 'x-wallet-signature': w.wallet.sign(`agent-coin-api:${ts}`) };
  assert.equal((await call(own)).set['x-afuel-free-remaining'], '498', 'one count for the wallet, whichever way');
  const carried = { ...await w.headers(), 'payment-signature': 'x' }; assert.equal((await call(carried)).free, false, 'a call that brings a payment is paid');
});

test('nobody links alone, for another, or with something old', async () => {
  const w = await world(), { links, body } = w;
  await assert.rejects(links.link(body({ by: null })), code('not_signed', 401));
  await assert.rejects(links.link({ ...body(), wallet_signature: undefined }), code('not_signed', 401));
  await assert.rejects(links.link(body({ by: w.thief })), code('not_the_owner', 403)); // a key of their own, on somebody else's vault
  await assert.rejects(links.link({ ...body(), wallet_signature: body({ from: w.stranger }).wallet_signature }), code('wallet_signature', 401));
  await assert.rejects(links.link({ ...body(), owner_signature: body({ vault: OTHER }).owner_signature }), code('owner_signature', 401));
  await assert.rejects(links.link({ ...body(), wallet: w.stranger.address }), code('wallet_signature', 401)); // the wallet changed under way
  await assert.rejects(links.link({ ...body({ unlink: true }), unlink: false }), code('wallet_signature', 401)); // an unlink is no link
  await assert.rejects(links.link(body({ vault: '0x00000000000000000000000000000000000000a9' })), code('not_a_vault', 404));
  await assert.rejects(links.link(body({ at: new Date(T0 - 11 * 60_000).toISOString() })), code('too_old', 401));
  await assert.rejects(links.link(body({ at: new Date(T0 + 61_000).toISOString() })), code('too_old', 401));
  for (const bad of [null, {}, { vault: VAULT }, { ...body(), vault: 'x' }, { ...body(), at: 5 }, { ...body(), unlink: 'yes' }, { ...body(), wallet: ['a'] }]) await assert.rejects(links.link(bad), (e) => e.status === 400);
  for (const [k, v] of [['owner_key', '0x00'], ['owner_signature', {}], ['wallet_signature', 7], ['owner_key', w.thief.publicKey]]) await assert.rejects(links.link({ ...body(), [k]: v }), (e) => e.status === 401);
  assert.equal((await links.status(VAULT)).linked, false);
});

test('a stolen agent key can\'t move the link, and is worth nothing once the owner acts', async () => {
  const w = await world(); await w.links.link(w.body());
  const invalid = async (h) => (await w.links.walletOf({ headers: h })).invalid ?? null;
  assert.equal(await invalid(await w.headers()), null);
  assert.equal(await invalid(await w.headers(VAULT, privateKeyToAccount(generatePrivateKey()))), 'not_the_agent');
  assert.equal(await invalid({ ...await w.headers(), 'x-vault': OTHER }), 'vault_not_linked', 'signed for one vault, sent for another');
  const old = await w.headers(); w.clock.now += 301_000; assert.equal(await invalid(old), 'invalid_signature', 'five minutes');
  for (const h of [{ 'x-vault': 'x' }, { 'x-vault': VAULT }, await w.headers('x'), { ...await w.headers(), 'x-vault-signature': '0x12' }, { ...await w.headers(), 'x-vault-signature': `0x${'f'.repeat(130)}` }]) assert.equal(await invalid(h), 'invalid_signature');
  // Stopped the way the page does it (no payments a day), another agent, another owner.
  for (const [change, why] of [[{ perDay: 0 }, 'not_the_agent'], [{ perPayment: 0 }, 'not_the_agent'], [{ agent: `0x${'0'.repeat(40)}` }, 'not_the_agent'], [{ agent: w.wallet && `0x${'12'.repeat(20)}` }, 'not_the_agent'], [{ ownerHash: w.thief.hash }, 'vault_not_linked']]) {
    const was = { ...w.chain.vaults[VAULT] }; Object.assign(w.chain.vaults[VAULT], change); w.clock.now += 61_000;
    assert.equal(await invalid(await w.headers()), why, JSON.stringify(change)); w.chain.vaults[VAULT] = was; w.clock.now += 61_000;
  }
  assert.equal(await invalid(await w.headers()), null);
});

test('either owner ends the link; what was signed before counts no more', async () => {
  for (const who of ['wallet', 'owner']) {
    const w = await world(); const link = w.body(); await w.links.link(link);
    await assert.rejects(w.links.link(link), code('newer_link', 409)); // the same once more
    w.clock.now += 1000; const later = w.body(); w.clock.now += 1000;
    await assert.rejects(w.links.link(w.body({ unlink: true, from: w.stranger, by: null })), code('not_linked', 404));
    // Somebody with a key of their own learns nothing: a wallet that is right and one that is wrong get the same answer.
    for (const guess of [w.wallet.address, w.stranger.address]) await assert.rejects(w.links.link(w.body({ unlink: true, by: w.thief, from: { address: guess } })), code('not_the_owner', 403));
    await assert.rejects(w.links.link(w.body({ unlink: true, by: w.thief, from: null })), code('not_the_owner', 403));
    await assert.rejects(w.links.link(w.body({ unlink: true, from: w.stranger })), code('not_linked', 404)); // both sign, for another wallet
    const end = who === 'wallet' ? w.body({ unlink: true, by: null }) : w.body({ unlink: true, from: null }); // the owner names no wallet
    assert.deepEqual(await w.links.link(end), { vault: VAULT, linked: false, since: end.at });
    assert.equal((await w.links.status(VAULT)).linked, false);
    assert.equal((await w.holders.fromRequest({ headers: await w.headers() })).invalid, 'vault_not_linked');
    w.clock.now += 1000; await assert.rejects(w.links.link(w.body({ unlink: true, from: null })), code('not_linked', 404));
    await assert.rejects(w.links.link(later), code('newer_link', 409)); // a link signed before the end doesn't bring it back
  }
});

test('X Layer or the store away: no link and no free call, and it says so', async () => {
  const w = await world(); await w.links.link(w.body()); w.clock.now += 61_000; w.chain.down = 'https://rpc.xlayer.tech';
  assert.equal((await w.links.walletOf({ headers: await w.headers() })).vault, VAULT, 'the second node'); w.clock.now += 61_000; w.chain.down = true;
  await assert.rejects(w.links.walletOf({ headers: await w.headers() }), code('chain_unreachable', 503));
  await assert.rejects(w.links.link(w.body()), code('chain_unreachable', 503));
  const set = {}; const req = { headers: await w.headers() }; let on = false;
  await createHolders({ env: { AFUEL_PAYMENTS: 'on' }, vaults: w.links, now: () => w.clock.now, log: {} }).payWithHolding(() => 0.001)(req, { set: (k, v) => { set[k] = v; } }, () => { on = true; });
  assert.deepEqual([on, req.fizzlCredits, set['x-afuel-holder']], [true, undefined, 'unavailable']);
  const broken = createVaultAfuel({ env: {}, store: { get: async () => { throw new Error('away'); } } });
  await assert.rejects(broken.status(VAULT), code('unavailable', 503));
  assert.equal(verifyEd25519('0OIl', Buffer.from('x'), 'y'), false);
});

test('the routes: a body with an ML-DSA key fits, a mistake is named, and what goes wrong inside is not told', async (t) => {
  const w = await world(), { createApp } = require('../server');
  let app = createApp({ env: {}, vaultAfuel: w.links }); const servers = [], open = async (a) => { const s = a.listen(0, '127.0.0.1'); servers.push(s); await new Promise((r) => s.once('listening', r)); return `http://127.0.0.1:${s.address().port}/api/v1/vault/afuel`; };
  t.after(() => servers.forEach((s) => { s.closeAllConnections?.(); s.close(); }));
  const url = await open(app), post = (b, u = url) => fetch(u, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });
  const r = await post(w.body()); assert.deepEqual([r.status, await r.json()], [200, { vault: VAULT, linked: true, since: '2026-12-30T12:00:00.000Z' }]);
  assert.equal((await (await fetch(`${url}?vault=${VAULT}`)).json()).linked, true);
  assert.deepEqual([(await fetch(url)).status, (await post({ ...w.body(), owner_key: 'x'.repeat(40_000) })).status], [400, 413]);
  const no = await post(w.body({ by: w.thief })); assert.equal(no.status, 403); assert.equal((await no.json()).error, 'not_the_owner');
  t.mock.method(console, 'error', () => {});
  const bad = await fetch(`${await open(createApp({ env: {}, vaultAfuel: { status: async () => { throw new Error('secret detail'); } } }))}?vault=${VAULT}`);
  assert.ok(bad.status >= 500); assert.doesNotMatch(await bad.text(), /secret/);
});

test('a link that waits on X Layer doesn\'t undo an end that came in meanwhile', async () => {
  const w = await world(); await w.links.link(w.body()); w.clock.now += 1000;
  const waiting = w.body(); w.clock.now += 1000; const end = w.body({ unlink: true, by: null });
  let go; const held = new Promise((r) => { go = r; }); w.chain.hold = (m) => (m === 'eth_blockNumber' ? held : null);
  const late = w.links.link(waiting); await new Promise((r) => setTimeout(r, 20));
  assert.equal((await w.links.link(end)).linked, false); go();
  await assert.rejects(late, code('newer_link', 409)); assert.equal((await w.links.status(VAULT)).linked, false);
});

test('two changes at once are written one after the other, whatever the store takes', async () => {
  const w = await world(), slow = { get: async (v) => { await new Promise((r) => setTimeout(r, 5)); return w.store.get(v); }, put: async (v, l) => { await new Promise((r) => setTimeout(r, 5)); return w.store.put(v, l); } };
  const links = createVaultAfuel({ env: {}, store: slow, now: () => w.clock.now, fetchImpl: w.fetchImpl });
  await links.link(w.body()); w.clock.now += 1000; const older = w.body(); w.clock.now += 1000; const end = w.body({ unlink: true, by: null });
  const [, late] = await Promise.allSettled([links.link(end), links.link(older)]);
  assert.equal(late.reason?.code, 'newer_link'); assert.equal((await links.status(VAULT)).linked, false);
  // A change that fails doesn't hold up the next.
  w.clock.now += 1000; const good = w.body();
  const [bad, next] = await Promise.allSettled([links.link(older), links.link(good)]);
  assert.equal(bad.reason?.code, 'newer_link'); assert.equal(next.value?.linked, true);
});

test('only a vault of this kind counts, read from the chain as it is now; an odd answer is no answer', async () => {
  const w = await world(); await w.links.link(w.body());
  w.chain.vaults[VAULT].ownerHash = w.thief.hash; w.clock.now += 1000; // another owner since: a link asks the chain, not what was read a second ago
  await assert.rejects(w.links.link(w.body()), code('not_the_owner', 403));
  assert.equal((await w.links.status(VAULT)).linked, false, 'and the status says so');
  w.chain.vaults[VAULT].ownerHash = w.owner.hash; w.clock.now += 61_000;
  const answers = (result, status = 200) => () => new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, ...result }), { status });
  const rules = require('viem').toFunctionSelector('rules()'), good = `0x363d3d373d3d3d363d73${CODE.slice(2)}5af43d82803e903d91602b57fd5bf3`;
  w.chain.says = { eth_getCode: answers({ result: '0x6001' }) }; await assert.rejects(w.links.link(w.body()), code('not_a_vault', 404)); // a contract of somebody else, with answers of its own
  for (const says of [{ eth_call: answers({ result: '0x' }) }, { eth_call: answers({ error: { message: 'no' }, result: '0x' }) }, { eth_call: ([q]) => (q.data === rules ? answers({ result: '0x' })() : null) }, { eth_getCode: answers({ result: good }, 500) }]) {
    w.clock.now += 11_000; w.chain.says = says; await assert.rejects(w.links.link(w.body()), code('chain_unreachable', 503));
  }
});

test('no node answers: the next agents aren\'t kept waiting for ten seconds, and nobody gets a free call', async () => {
  const w = await world(); await w.links.link(w.body()); await w.links.link(w.body({ vault: OTHER, by: w.thief })); w.clock.now += 61_000; w.chain.down = true;
  const ask = async () => assert.rejects(w.links.walletOf({ headers: await w.headers() }), code('chain_unreachable', 503));
  await ask(); const reads = w.chain.reads; await ask(); assert.equal(w.chain.reads, reads);
  w.chain.down = false; w.clock.now += 1000; assert.equal((await w.links.link(w.body({ vault: OTHER, by: w.thief, unlink: true, from: null }))).linked, false, 'an owner is not held up');
  assert.equal((await w.links.walletOf({ headers: await w.headers() })).vault, VAULT); // X Layer answers again, for everybody
  w.clock.now += 61_000; w.chain.down = true; await ask();
  w.clock.now += 11_000; w.chain.down = false; assert.equal((await w.links.walletOf({ headers: await w.headers() })).vault, VAULT);
});

test('calls that come in together get no more than the wallet\'s number, by the vault\'s agent and the wallet itself', async () => {
  const w = await world(); w.holdings[w.wallet.address] = 100_000n; await w.links.link(w.body());
  // Everybody has read the count before the first is counted.
  let go; const together = new Promise((r) => { go = r; });
  const holders = createHolders({ env: { AFUEL_PAYMENTS: 'on', SOLANA_RPC_URL: 'http://solana' }, now: () => w.clock.now, vaults: w.links,
    fetchImpl: async () => { await together; return new Response(JSON.stringify({ result: { value: [{ account: { data: { parsed: { info: { tokenAmount: { amount: '100000000000' } } } } } }] } })); } });
  const headers = await w.headers(), ts = String(Math.floor(w.clock.now / 1000)), own = { 'x-wallet': w.wallet.address, 'x-wallet-timestamp': ts, 'x-wallet-signature': w.wallet.sign(`agent-coin-api:${ts}`) };
  const reqs = Array.from({ length: 60 }, (_, i) => ({ headers: i % 6 ? headers : own })), left = [];
  const all = reqs.map((req) => holders.payWithHolding(() => 0.001)(req, { set: (k, v) => { if (k === 'x-afuel-free-remaining') left.push(Number(v)); }, on() {}, once() {} }, () => {}));
  await new Promise((r) => setTimeout(r, 100)); go(); await Promise.all(all);
  const free = reqs.filter((r) => r.fizzlCredits);
  assert.equal(free.length, 20); assert.equal(Math.min(...left), 0);
  // The usage log takes the payer from here: the vault, not the wallet it is linked to.
  assert.deepEqual([...new Set(free.map((r) => r.fizzlCredits.wallet))].sort(), [VAULT, w.wallet.address].sort());
});

test('in Redis a link has its end, and without Redis there is no answer', async () => {
  const kept = [], client = { on() {}, connect: async () => {}, isReady: true, get: async () => JSON.stringify({ wallet: 'w', time: 1 }), set: async (...a) => { kept.push(a); } };
  const store = redisLinkStore('redis://127.0.0.1:1', { connect: () => client, log: {} }); await new Promise((r) => setTimeout(r, 5));
  await store.put(VAULT, { wallet: 'w', time: 1 }); assert.deepEqual(kept, [[`fizzl-vault-afuel:${VAULT}`, '{"wallet":"w","time":1}', { EX: 400 * 86400 }]]);
  assert.equal((await store.get(VAULT)).wallet, 'w'); client.isReady = false; await assert.rejects(store.get(VAULT), /not connected/);
});

test('in the whole server: the linked vault\'s agent has free calls, is told nothing about the wallet, and the routes have a limit', async (t) => {
  const w = await world(); w.clock.now = Date.now(); await w.links.link(w.body());
  const { createApp } = require('../server'), http = require('node:http'), servers = [];
  const listen = async (h) => { const s = http.createServer(h).listen(0, '127.0.0.1'); servers.push(s); await new Promise((r) => s.once('listening', r)); return `http://127.0.0.1:${s.address().port}`; };
  t.after(() => servers.forEach((s) => { s.closeAllConnections?.(); s.close(); }));
  const solana = await listen((_req, res) => res.end(JSON.stringify({ result: { value: [{ account: { data: { parsed: { info: { tokenAmount: { amount: '100000000000' } } } } } }] } })));
  const facilitator = await listen((_req, res) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ kinds: [{ x402Version: 2, scheme: 'exact', network: 'eip155:8453' }], extensions: [], signers: {} })); });
  const url = await listen(createApp({ env: { AFUEL_PAYMENTS: 'on', SOLANA_RPC_URL: solana, FACILITATOR_URL: facilitator, AGENT_PAYOUT_WALLET: VAULT, DOCTOR_WARM_BAZAAR_INDEX: '0' }, vaultAfuel: w.links, rateLimit: { windowMs: 60_000, max: 2 } }));
  const r = await fetch(`${url}/api/v1/afuel/holder`, { headers: await w.headers() }), text = await r.text(), d = JSON.parse(text);
  assert.deepEqual([r.status, d.vault, d.tier, d.free_calls_left_today], [200, VAULT, 'bronze', 20]); assert.ok(!text.includes(w.wallet.address));
  const wrong = await fetch(`${url}/api/v1/afuel/holder`, { headers: await w.headers(VAULT, privateKeyToAccount(generatePrivateKey())) }); assert.deepEqual([wrong.status, (await wrong.json()).error], [401, 'not_the_agent']);
  const codes = async (n, f) => { const out = []; for (let i = 0; i < n; i++) out.push((await f()).status); return out; };
  assert.deepEqual(await codes(3, () => fetch(`${url}/api/v1/vault/afuel`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })), [400, 400, 429]);
  assert.deepEqual(await codes(7, () => fetch(`${url}/api/v1/vault/afuel?vault=${VAULT}`)), [200, 200, 200, 200, 200, 200, 429]);
});
