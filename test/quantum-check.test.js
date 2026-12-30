// The quantum check (lib/quantum-check.js): is a wallet's public key already visible on chain? On made-up chains: no network.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createQuantumCheck, validateAddress, chainOf, xrplAddressOf, TODAY, EVM } = require('../lib/quantum-check');
const { createApp } = require('../server');

const A = `0x${'a1'.repeat(20)}`;
const pad = (hex) => `0x${hex.replace(/^0x/, '').padStart(64, '0')}`;
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

// EVM chains of our own: per host { nonce, code, permits, owners, owner, down }, and the payment events on Base by block.
function world({ chains = {}, events = [], logs = 'ok', accounts = {} } = {}) {
  const asked = [];
  const fetchImpl = async (url, init) => {
    const chain = EVM.find((c) => c.rpcs.includes(url));
    const state = chains[chain?.name] || {};
    const body = JSON.parse(init.body);
    if (!Array.isArray(body)) {
      asked.push(body.params[0]);
      if (logs !== 'ok') return json({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'limit' } });
      const { fromBlock, toBlock, topics } = body.params[0];
      return json({ jsonrpc: '2.0', id: 1, result: events.filter((e) => e.block >= Number(fromBlock) && e.block <= Number(toBlock) && topics[1] === pad(e.from)).map((e) => ({ transactionHash: e.tx, blockNumber: `0x${e.block.toString(16)}` })) });
    }
    if (state.down) throw new Error('down');
    const one = ({ id, method, params }) => {
      const at = accounts[params[0]] || (params[0] === A ? state : {});
      if (method === 'eth_getTransactionCount') return { id, result: `0x${(at.nonce || 0).toString(16)}` };
      if (method === 'eth_getCode') return { id, result: at.code || '0x' };
      if (method === 'eth_blockNumber') return { id, result: '0xf4240' };
      const data = params[0].data;
      if (data.startsWith('0x7ecebe00')) return { id, result: pad((state.permits || 0).toString(16)) };
      const answer = data === '0xa0e67e2b' ? state.owners : state.owner;
      return answer ? { id, result: answer } : { id, error: { code: 3, message: 'execution reverted' } };
    };
    return json(body.map(one).reverse()); // some nodes answer in another order
  };
  return { asked, check: (address = A, options = {}) => createQuantumCheck({ fetchImpl, ...options }).check(address) };
}

test('an address is told apart by its form and checksum', () => {
  const known = {
    evm: '0xA12871853F653F76EC303B94AC4fb6C46578a3F1', solana: 'ATWJ82T8nRdQwZnaysB68N5EpaSvLRsQP4h6eWmaJBH9', xrpl: 'rwgo2hdRXMbd8aXBimpcFVUzQ1nn15J8y5',
    algorand: '2U3EALOHKQR4EYSTCP2LV35LPCM2ETYPPXJWXLONICXSEZJC3BCMNJ6P4Y', stellar: 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN', concordium: '3t4YnWTTYwqLNQHcrYvE5bQWtgkfx8gMNwwm1dRbi61ofFURpp',
  };
  for (const [chain, address] of Object.entries(known)) assert.equal(chainOf(address), chain, chain);
  for (const bad of [null, 7, '', '   ', '0x12', `${known.evm}0`, known.xrpl.replace('5J8', '5J9'), known.algorand.slice(0, -1) + 'A', known.stellar.slice(0, -1) + 'A', known.concordium.slice(0, -1) + 'q', 'word '.repeat(12), 'x'.repeat(200)]) assert.ok(validateAddress(bad).error, String(bad));
  assert.match(validateAddress('bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq').error, /Bitcoin/);
  assert.equal(validateAddress(` ${known.evm} `).address, known.evm.toLowerCase());
});

test('EVM: one transaction on any chain shows the key', async () => {
  const d = await world({ chains: { Celo: { nonce: 1 } } }).check();
  assert.equal(d.outcome, 'visible');
  assert.deepEqual(d.evidence.map((e) => e.what), ['1 transaction sent on Celo']);
  assert.match(d.evidence[0].where, /block 1000000/);
});

test('EVM: a count of 0 is not the end of it: a signed payment or a permit shows the key too', async () => {
  const tx = `0x${'cd'.repeat(32)}`;
  for (const block of [999_999, 1_000_000 - 3 * 49_000 + 1]) {
    const paid = await world({ events: [{ from: A, tx, block }] }).check();
    assert.equal(paid.outcome, 'visible', String(block));
    assert.equal(paid.evidence[0].tx, tx);
    assert.match(paid.why, /x402/);
  }
  const permit = await world({ chains: { Arbitrum: { permits: 2 } } }).check();
  assert.equal(permit.outcome, 'visible');
  assert.match(permit.evidence[0].what, /2 USDC permits used on Arbitrum/);
  const other = await world({ events: [{ from: `0x${'b2'.repeat(20)}`, tx, block: 999_999 }] }).check();
  assert.equal(other.outcome, 'not_seen', 'the payment of another wallet says nothing');
});

test('EVM: nothing found is "not seen", with what was not looked at, and never "safe" or "hidden"', async () => {
  const w = world();
  const d = await w.check();
  assert.equal(d.outcome, 'not_seen');
  assert.equal(w.asked.length, 3);
  assert.deepEqual(w.asked.map((q) => [Number(q.fromBlock), Number(q.toBlock)]), [[951_001, 1_000_000], [902_001, 951_000], [853_001, 902_000]], 'no block is skipped or read twice');
  assert.match(d.looked_at.join(), /the last 3 days/);
  assert.match(d.not_looked_at.join(), /before that/);
  assert.match(d.why, /not proof/);
  assert.ok(d.evidence.length === EVM.length);
  const blind = await world({ logs: 'no' }).check();
  assert.equal(blind.outcome, 'not_seen');
  assert.doesNotMatch(blind.looked_at.join(), /EIP-3009/);
  assert.match(blind.not_looked_at[0], /EIP-3009.*didn't answer/);
});

test('EVM: a chain that does not answer is named; without Ethereum or Base there is no "not seen"', async () => {
  const some = await world({ chains: { Celo: { down: true } } }).check();
  assert.equal(some.outcome, 'not_seen');
  assert.match(some.not_looked_at.join(), /didn't answer just now: Celo/);
  for (const name of ['Ethereum', 'Base']) {
    const d = await world({ chains: { [name]: { down: true } } }).check();
    assert.equal(d.outcome, 'cannot_say', name);
    assert.match(d.why, new RegExp(name));
  }
  const seen = await world({ chains: { Ethereum: { down: true }, Base: { nonce: 5 } } }).check();
  assert.equal(seen.outcome, 'visible', 'one signature is enough, whatever is down');
  await assert.rejects(world({ chains: Object.fromEntries(EVM.map((c) => [c.name, { down: true }])) }).check(), { statusCode: 502, code: 'chain_unreachable' });
});

test('EVM: EIP-7702 is a signature of the account; a contract has owners instead of a key', async () => {
  const handed = await world({ chains: { Base: { code: `0xef0100${'11'.repeat(20)}` } } }).check();
  assert.equal(handed.outcome, 'visible');
  assert.match(handed.evidence[0].what, /EIP-7702/);

  const [one, two, three] = ['c1', 'c2', 'c3'].map((b) => `0x${b.repeat(20)}`);
  const owners = `0x${[pad('20'), pad('3'), pad(one), pad(two), pad(three)].map((w) => w.slice(2)).join('')}`;
  const safe = await world({ chains: { Base: { nonce: 1, code: '0x6080', owners } }, accounts: { [one]: { nonce: 3 }, [three]: { nonce: 1, code: '0x6080' } } }).check();
  assert.equal(safe.outcome, 'cannot_say', 'a contract\'s own count is no signature');
  assert.deepEqual(safe.owners, [{ address: one, key: 'visible' }, { address: two, key: 'not_seen' }, { address: three, key: 'contract' }]);

  const owned = await world({ chains: { Base: { code: '0x6080', owner: pad(one) } } }).check();
  assert.deepEqual(owned.owners, [{ address: one, key: 'not_seen' }]);
  for (const odd of [pad('0'), '0x', '0x1234', `0x${'f'.repeat(64)}`]) assert.equal((await world({ chains: { Base: { code: '0x6080', owner: odd, owners: odd } } }).check()).owners, undefined, odd);
});

test('EVM: a Fizzl agent vault has two kinds of keys, but only with exactly its code on X Layer', async () => {
  const vaultCode = `0x${'0e'.repeat(20)}`;
  const code = `0x363d3d373d3d3d363d73${'0e'.repeat(20)}5af43d82803e903d91602b57fd5bf3`;
  const d = await world({ chains: { 'X Layer': { code } } }).check(A, { vaultCode });
  assert.equal(d.outcome, 'split');
  assert.match(d.why, /ML-DSA-65.*ECDSA/);
  assert.equal((await world({ chains: { Base: { code } } }).check(A, { vaultCode })).outcome, 'cannot_say');
  assert.equal((await world({ chains: { 'X Layer': { code: code.replace('0e', '0f') } } }).check(A, { vaultCode })).outcome, 'cannot_say');
});

test('Solana and Stellar: the address is the key, except for a program or a contract; nothing is asked', async () => {
  const { check } = createQuantumCheck({ fetchImpl: () => assert.fail('no network needed') });
  assert.equal((await check('ATWJ82T8nRdQwZnaysB68N5EpaSvLRsQP4h6eWmaJBH9')).outcome, 'visible');
  assert.equal((await check('Gu4zhaf9zLj3mojKfghWU8oAXnYbBPTbcGTyuVHeWJtv')).outcome, 'cannot_say', 'a program address');
  assert.equal((await check('GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN')).outcome, 'visible');
});

test('Algorand: how the account signs, also after it handed its signing over', async () => {
  const [own, other] = ['RWPYGV7I3P3L6EK72TVDGNMVRIONR6WCDCCLWLWO3DLUWUHKMSMJ6QHAAE', '2U3EALOHKQR4EYSTCP2LV35LPCM2ETYPPXJWXLONICXSEZJC3BCMNJ6P4Y'];
  const run = (accounts, status = 200, last = []) => createQuantumCheck({ fetchImpl: async (url) => { if (url.includes('/v2/transactions?')) return json({ transactions: last }); const a = accounts[url.split('/').pop()]; return a ? json({ account: { 'current-round': 9, ...a } }, status) : json({ message: 'no accounts found' }, 404); } }).check(own);
  assert.equal((await run({ [own]: { 'sig-type': 'sig' } })).outcome, 'visible');
  assert.equal((await run({ [own]: { 'sig-type': 'pqsig' } })).outcome, 'post_quantum');
  assert.equal((await run({ [own]: { 'sig-type': 'msig' } })).outcome, 'visible');
  assert.equal((await run({ [own]: { 'sig-type': 'lsig' } })).outcome, 'cannot_say');
  assert.equal((await run({ [own]: {} })).outcome, 'cannot_say');
  assert.equal((await run({})).outcome, 'cannot_say');
  const to = await run({ [own]: { 'sig-type': 'sig', 'auth-addr': other }, [other]: { 'sig-type': 'pqsig' } });
  assert.equal(to.outcome, 'post_quantum', 'an ordinary account rekeyed to Falcon');
  assert.match(to.evidence[0].what, /handed over to 2U3E/);
  assert.equal((await run({ [own]: { 'sig-type': 'pqsig', 'auth-addr': other }, [other]: { 'sig-type': 'sig' } })).outcome, 'visible', 'and back to an ordinary key');
  await assert.rejects(run({ [own]: {} }, 500), { code: 'chain_unreachable' });
});

test('Algorand: the signature under the last transaction of a rekeyed account counts only when its new signer put it there', async () => {
  const [own, other] = ['RWPYGV7I3P3L6EK72TVDGNMVRIONR6WCDCCLWLWO3DLUWUHKMSMJ6QHAAE', '2U3EALOHKQR4EYSTCP2LV35LPCM2ETYPPXJWXLONICXSEZJC3BCMNJ6P4Y'];
  const run = (last) => createQuantumCheck({ fetchImpl: async (url) => (url.includes('/v2/transactions?') ? json({ transactions: last }) : url.endsWith(own) ? json({ account: { 'current-round': 9, 'sig-type': 'pqsig', 'auth-addr': other } }) : json({}, 404)) }).check(own);
  assert.equal((await run([{ 'auth-addr': other, signature: { pqsig: {} } }])).outcome, 'post_quantum');
  assert.equal((await run([{ 'auth-addr': other, signature: { multisig: {} } }])).outcome, 'visible');
  assert.equal((await run([{ signature: { pqsig: {} } }])).outcome, 'cannot_say', 'the rekeying itself, signed with the old Falcon key');
  assert.equal((await run([])).outcome, 'cannot_say');
});

// Two keys of the documentation's kind: any 33 bytes make an address.
const K1 = `02${'11'.repeat(32)}`;
const K2 = `ED${'22'.repeat(32)}`;
const [R1, R2] = [K1, K2].map(xrplAddressOf);
const OTHER = xrplAddressOf(`03${'33'.repeat(32)}`);
function ledger({ root = {}, flags = {}, signers, txs = [], page = 100, missing = false }) {
  const asked = [];
  const fetchImpl = async (_url, init) => {
    const { method, params: [p] } = JSON.parse(init.body);
    if (missing) return json({ result: { error: 'actNotFound' } });
    if (method === 'account_info') return json({ result: { account_data: { Account: R1, Flags: 0, ...root }, account_flags: flags, ...(signers ? { signer_lists: [{ SignerEntries: signers.map((Account) => ({ SignerEntry: { Account } })) }] } : {}) } });
    asked.push(p);
    const list = p.forward ? txs : [...txs].reverse();
    const from = p.marker || 0;
    return json({ result: { transactions: list.slice(from, from + page).map((tx, i) => ({ tx, meta: {}, n: i })), ...(from + page < list.length ? { marker: from + page } : {}) } });
  };
  return { asked, check: () => createQuantumCheck({ fetchImpl }).check(R1) };
}
const sent = (key, more = {}) => ({ Account: R1, SigningPubKey: key, hash: 'AB'.repeat(32), ledger_index: 77, ...more });
const received = { Account: OTHER, Destination: '', SigningPubKey: `03${'33'.repeat(32)}`, hash: 'CD'.repeat(32), ledger_index: 70 };

test('XRP Ledger: the address of a public key', () => {
  assert.equal(xrplAddressOf('0330E7FC9D56BB25D6893BA3F317AE5BCF33B3291BD63DB32654A313222F7FD020'), 'rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh', 'the ledger\'s first account');
});

test('XRP Ledger: visible from the first transaction the account signs itself', async () => {
  const d = await ledger({ txs: [received, sent(K1)] }).check();
  assert.equal(d.outcome, 'visible');
  assert.equal(d.evidence[0].tx, 'AB'.repeat(32));
  assert.equal((await ledger({ txs: [received] }).check()).outcome, 'not_seen', 'receiving shows nothing');
  assert.equal((await ledger({ missing: true }).check()).outcome, 'not_seen');
  assert.equal((await ledger({ txs: Array(500).fill(received) }).check()).outcome, 'cannot_say', 'more transactions than are read');
});

test('XRP Ledger: after a swap only the key that may sign now counts', async () => {
  const swap = { root: { RegularKey: R2 }, flags: { disableMasterKey: true } };
  const fresh = await ledger({ ...swap, txs: [sent(K1)] }).check();
  assert.equal(fresh.outcome, 'not_seen');
  assert.match(fresh.why, /changed its key/);
  const used = ledger({ ...swap, txs: [sent(K1), sent(K2)] });
  assert.equal((await used.check()).outcome, 'visible');
  assert.equal(used.asked[0].forward, false, 'the newest first');
  assert.equal((await ledger({ root: { RegularKey: R2, Flags: 0x00100000 }, txs: [sent(K1)] }).check()).outcome, 'not_seen', 'the flag in the account itself');
  assert.equal((await ledger({ root: { RegularKey: R2 }, txs: [sent(K1)] }).check()).outcome, 'visible', 'the first key still works');
  const signed = sent('', { Signers: [{ Signer: { Account: R2, SigningPubKey: K2 } }] });
  assert.equal((await ledger({ flags: { disableMasterKey: true }, signers: [R2], txs: [signed] }).check()).outcome, 'visible', 'a signer of its list');
  assert.equal((await ledger({ flags: { disableMasterKey: true }, signers: [OTHER], txs: [signed] }).check()).outcome, 'not_seen', 'a signer that was replaced');
  assert.equal((await ledger({ ...swap, txs: [sent(K1), { ...received, Account: R2, SigningPubKey: K2 }] }).check()).outcome, 'visible', 'the regular key signed for its own account');
});

test('Concordium: the keys stand in the account; an unknown account is not called visible', async () => {
  const address = '3t4YnWTTYwqLNQHcrYvE5bQWtgkfx8gMNwwm1dRbi61ofFURpp';
  const run = (body, status) => createQuantumCheck({ fetchImpl: async () => json(body, status) }).check(address);
  assert.equal((await run({ finalizedBalance: { accountIndex: 0 } })).outcome, 'visible');
  assert.equal((await run({})).outcome, 'cannot_say');
  await assert.rejects(run({}, 500), { code: 'chain_unreachable' });
});

test('every outcome on every chain comes with what the chain has today, a date and a source; no big words', () => {
  for (const [chain, t] of Object.entries(TODAY)) {
    assert.match(t.as_of, /^\d{4}-\d\d-\d\d$/, chain);
    assert.match(t.source, /^https:\/\//, chain);
  }
  const texts = ['lib/quantum-check.js', 'public/quantum-check.html'].map((f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8'));
  for (const t of texts) assert.doesNotMatch(t.replace(/^\s*\/\/.*$/gm, ''), /quantum[- ](safe|proof|resistant)|\bsafe(ly)?\b/i);
});

test('the page says about each chain exactly what the check says', () => {
  const page = fs.readFileSync(path.join(__dirname, '..', 'public', 'quantum-check.html'), 'utf8');
  for (const [chain, t] of Object.entries(TODAY)) {
    assert.ok(page.includes(`<p class="note">${t.text}</p>`), chain);
    assert.ok(page.includes(`href="${t.source}"`), chain);
    assert.equal(t.as_of, '2026-12-30', `${chain}: the date on the page moves along`);
  }
  assert.match(page, /Looked up on 30 December 2026\./);
});

test('the routes: 10 a day together, a failed reading costs nothing, a bad address neither', async (t) => {
  let fail = false;
  let hold = null;
  const events = [];
  const quantumCheck = { check: async (address) => { if (hold) await hold; if (fail === 'chain') throw Object.assign(new (require('../lib/quantum-check').CheckError)(502, 'chain_unreachable', 'no answer')); if (fail) throw new Error('a secret detail'); return { address, chain: 'evm', outcome: 'not_seen' }; } };
  const app = createApp({ allowPrivate: true, env: { DOCTOR_WARM_BAZAAR_INDEX: '0' }, quantumCheck, usageLog: { middleware: (describe) => (req, res, next) => { const send = res.json.bind(res); res.json = (b) => { events.push(describe(req, res, b)); return send(b); }; next(); }, record() {} } });
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  t.after(() => server.close());
  const at = `http://127.0.0.1:${server.address().port}`;
  const get = (a) => fetch(`${at}/api/v1/quantum-check?address=${a}`);
  const post = (a) => fetch(`${at}/api/quantum-check`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ address: a }) });

  assert.equal((await get('nonsense')).status, 400);
  assert.equal((await post({ $ne: 1 })).status, 400);
  assert.equal((await fetch(`${at}/api/v1/quantum-check?address=${A}&address=${A}`)).status, 400);
  fail = 'chain';
  assert.deepEqual([(await get(A)).status, (await (await get(A)).json()).error], [502, 'chain_unreachable']);
  fail = true;
  const odd = await (await get(A)).json();
  assert.equal(odd.error, 'check_failed');
  assert.doesNotMatch(JSON.stringify(odd), /secret/);
  fail = false;

  let open;
  hold = new Promise((resolve) => { open = resolve; });
  const four = [get(A), get(A), post(A), post(A)];
  await new Promise((resolve) => setTimeout(resolve, 150));
  const fifth = await get(A);
  assert.equal(fifth.status, 503, 'at most four at once');
  assert.equal(fifth.headers.get('retry-after'), '10');
  open(); hold = null;
  assert.deepEqual((await Promise.all(four)).map((r) => r.status), [200, 200, 200, 200]);

  const left = [];
  for (let i = 0; i < 6; i++) left.push((await (await (i % 2 ? get : post)(A)).json()).free_left);
  assert.deepEqual(left, [5, 4, 3, 2, 1, 0]);
  const over = await get(A);
  assert.equal(over.status, 429);
  assert.ok(Number(over.headers.get('retry-after')) > 86_000);
  assert.equal((await fetch(`${at}/quantum-check`)).status, 200);
  const logged = events.filter((e) => e?.route === 'quantum check');
  assert.ok(logged.length > 15);
  assert.ok(!JSON.stringify(logged).includes(A), 'the address is not in the usage log');
  assert.deepEqual(logged.find((e) => e.result.status === 200).input, { chain: 'evm' });
});
