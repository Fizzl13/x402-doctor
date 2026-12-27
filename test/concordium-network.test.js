// Concordium payment options (ccd:): x402's exact scheme on Concordium (specs/schemes/exact/scheme_exact_concordium.md,
// @x402/concordium). A known network with a Concordium account as payTo, CCD or a protocol-level token as asset, an
// atomic amount and the facilitator's sponsor account in extra.feePayer. Not a dollar stablecoin, so the preflight
// says priced_on_concordium (max_usd unchecked) instead of "unknown network".
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { preflight } = require('../lib/preflight');
const { repairedBuyerProof } = require('../lib/concordium-proof');
const { diagnose } = require('../lib/diagnose');
const { createSafeFetch } = require('../lib/safe-fetch');
const { isConcordiumAddress, familyOf, NETWORKS } = require('../lib/networks');
const { RECIPES } = require('../lib/recipes');

const MAINNET = 'ccd:9dd9ca4d19e9393877d2c44b70f89acb';
const TESTNET = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const PAY_TO = '3dt3UMPzRASZndjmKpSWgCP2HhmoxZrgs8FDPtZjNHZzj13hhB'; // a real mainnet account (checksum OK)
const FEE_PAYER = '4nkWEqH5534jL4LkSQAuL6zZdZugaU171DXqVvWB7uHbecuYS6'; // a facilitator's sponsor account
function seller(accept) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const origin = `http://127.0.0.1:${server.address().port}`;
      res.setHeader('content-type', 'application/json');
      if (req.url === '/openapi.json') { res.statusCode = 404; return res.end('{}'); }
      const challenge = { x402Version: 2, resource: { url: `${origin}/paid`, mimeType: 'application/json', description: 'x' }, accepts: [{ scheme: 'exact', maxTimeoutSeconds: 60, ...accept }] };
      res.statusCode = 402;
      res.setHeader('PAYMENT-REQUIRED', Buffer.from(JSON.stringify(challenge)).toString('base64'));
      res.end(JSON.stringify(challenge));
    }).listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}/paid`));
    server.unref();
  });
}
const safeFetch = createSafeFetch({ allowPrivate: true });
const ccd = (over = {}) => ({ network: MAINNET, asset: 'CCD', amount: '10000', payTo: PAY_TO, extra: { feePayer: FEE_PAYER }, ...over });
const by = (r, id) => r.checks.find((c) => c.id === id);

test('Concordium accounts and the concordium family', () => {
  assert.equal(isConcordiumAddress(PAY_TO), true);
  assert.equal(isConcordiumAddress(`${MAINNET}:${PAY_TO}`), true, 'the CAIP-10 form');
  assert.equal(isConcordiumAddress(`${PAY_TO.slice(0, -1)}C`), false, 'checksum');
  assert.equal(isConcordiumAddress('0x1111111111111111111111111111111111111111'), false);
  assert.equal(familyOf(MAINNET), 'concordium');
  assert.equal(NETWORKS[MAINNET].testnet, false);
  assert.equal(NETWORKS[TESTNET].testnet, true);
});

test('diagnose: a CCD option is checked as Concordium, with the settlement note', async () => {
  const r = await diagnose(await seller(ccd()), { safeFetch });
  assert.equal(by(r, 'accepts[0]-network').status, 'pass');
  assert.equal(by(r, 'accepts[0]-payto').status, 'pass');
  assert.match(by(r, 'accepts[0]-amount').message, /0\.01 CCD, 6 decimals/);
  assert.equal(by(r, 'accepts[0]-settlement').status, 'info');
  assert.match(by(r, 'accepts[0]-settlement').message, /@x402\/concordium/);
  assert.doesNotMatch(by(r, 'accepts[0]-settlement').message, /no x402 scheme|exists yet/);
  assert.equal(by(r, 'accepts[0]-feepayer').status, 'pass');
  assert.deepEqual(r.checks.filter((c) => c.id.startsWith('accepts[0]') && (c.status === 'fail' || c.status === 'warn')).map((c) => c.message), []);
});

test('diagnose: extra.feePayer missing (warn), not a Concordium account or the payTo itself (fail), with a recipe', async () => {
  const none = await diagnose(await seller(ccd({ extra: {} })), { safeFetch });
  assert.equal(by(none, 'accepts[0]-feepayer').status, 'warn');
  assert.equal(RECIPES.find((x) => x.match({ ...by(none, 'accepts[0]-feepayer'), option: 0 })).key, 'concordium-feepayer');
  const evm = await diagnose(await seller(ccd({ extra: { feePayer: '0x1111111111111111111111111111111111111111' } })), { safeFetch });
  assert.equal(by(evm, 'accepts[0]-feepayer').status, 'fail');
  assert.equal(RECIPES.find((x) => x.match({ ...by(evm, 'accepts[0]-feepayer'), option: 0 })).key, 'concordium-feepayer');
  const self = await diagnose(await seller(ccd({ extra: { feePayer: PAY_TO } })), { safeFetch });
  assert.match(by(self, 'accepts[0]-feepayer').message, /equals payTo/);
});

test('diagnose: a PLT option shows its amount with extra.decimals; mistakes fail', async () => {
  const plt = await diagnose(await seller(ccd({ asset: 'EURR', amount: '2500000', extra: { feePayer: FEE_PAYER, decimals: 6 } })), { safeFetch });
  assert.match(by(plt, 'accepts[0]-amount').message, /2\.5 EURR, 6 decimals/);
  const noDecimals = await diagnose(await seller(ccd({ asset: 'EURR', amount: '2500000' })), { safeFetch });
  assert.equal(by(noDecimals, 'accepts[0]-amount').status, 'pass');
  assert.doesNotMatch(by(noDecimals, 'accepts[0]-amount').message, /decimals\)/);
  const typo = await diagnose(await seller(ccd({ payTo: `${PAY_TO.slice(0, -1)}C` })), { safeFetch });
  assert.match(by(typo, 'accepts[0]-payto').message, /checksum/);
  const evm = await diagnose(await seller(ccd({ payTo: '0x1111111111111111111111111111111111111111' })), { safeFetch });
  assert.equal(by(evm, 'accepts[0]-payto').status, 'fail');
  const asset = await diagnose(await seller(ccd({ asset: 'Euro stablecoin' })), { safeFetch });
  assert.equal(by(asset, 'accepts[0]-asset').status, 'fail');
  assert.equal(RECIPES.find((x) => x.match({ ...by(asset, 'accepts[0]-asset'), option: 0 })).key, 'concordium-option');
  const amount = await diagnose(await seller(ccd({ amount: '0.01' })), { safeFetch });
  assert.equal(by(amount, 'accepts[0]-amount').status, 'fail');
});

test('preflight: a Concordium option is priced_on_concordium on a known mainnet, not unknown_network', async () => {
  const r = await preflight(await seller(ccd()), { safeFetch });
  const codes = r.reasons.map((x) => x.code);
  assert.ok(codes.includes('priced_on_concordium'), JSON.stringify(r.reasons));
  assert.ok(!codes.includes('no_settlement_yet'));
  assert.ok(!codes.includes('unknown_network') && !codes.includes('unknown_asset'), JSON.stringify(r.reasons));
  assert.deepEqual([r.options[0].network_name, r.options[0].testnet], ['Concordium', false]);
  assert.equal(r.verdict, 'caution');
});

// Zero-knowledge proofs on both sides (lib/concordium-proof.js): a seller that sells only to buyers who prove a fact
// (extra.buyerProof), and the seller's own proof about who stands behind its payTo, in the web check and the preflight.
test('diagnose: extra.buyerProof is an info line (what the buyer must prove, and how); unknown facts warn, with a recipe', async () => {
  const r = await diagnose(await seller(ccd({ network: TESTNET, extra: { feePayer: FEE_PAYER, buyerProof: ['adult'] } })), { safeFetch });
  const c = by(r, 'accepts[0]-buyer-proof');
  assert.equal(c.status, 'info');
  assert.match(c.message, /an adult \(18 or older\).*role=buyer.*concordium-buyer-proof/);
  const bad = await diagnose(await seller(ccd({ network: TESTNET, extra: { feePayer: FEE_PAYER, buyerProof: ['rich'] } })), { safeFetch });
  const w = by(bad, 'accepts[0]-buyer-proof');
  assert.equal(w.status, 'warn');
  assert.ok(RECIPES.some((x) => x.match(w)), 'has a fix recipe');
  const plain = await diagnose(await seller(ccd()), { safeFetch });
  assert.equal(by(plain, 'accepts[0]-buyer-proof'), undefined);
  // A seller with a list of its own: the countries in plain words, and the page with the list filled in.
  const ask = async (buyerProof) => by(await diagnose(await seller(ccd({ network: TESTNET, extra: { feePayer: FEE_PAYER, buyerProof } })), { safeFetch }), 'accepts[0]-buyer-proof');
  const list = await ask(['adult', { residenceIn: ['de', 'AT', 'GB'] }]);
  assert.equal(list.status, 'info');
  assert.match(list.message, /an adult \(18 or older\) and living in Austria, Germany or United Kingdom .*role=buyer&residence=AT,DE,GB and/);
  for (const [wrong, said] of [[['adult', { residenceIn: ['UK'] }], /\["UK"\]/], [['adult', { residenceIn: [] }], /residenceIn/], [{ facts: ['adult'], residenceIn: ['AT'] }, /"residenceIn"/], [['constructor'], /"constructor"/]]) {
    const w2 = await ask(wrong);
    assert.equal(w2.status, 'warn', JSON.stringify(wrong));
    assert.match(w2.message, said);
    assert.match(w2.hint, /GB, not UK/);
  }
  // What the facilitator refuses is never passed over: not a list, or an empty one.
  for (const wrong of ['adult', [], {}, { facts: 'adult' }, { facts: [] }, true, 0]) {
    const w = await ask(wrong);
    assert.equal(w.status, 'warn', JSON.stringify(wrong));
    assert.match(w.message, /no Concordium facilitator checks/);
  }
  // Or a tie to those countries that the seller chooses.
  const tie = (countryIn, ...by) => ({ countryIn, by });
  const tied = await ask(['adult', tie(['gb', 'AT'], 'nationality', 'countryOfResidence')]);
  assert.equal(tied.status, 'info');
  assert.match(tied.message, /an adult \(18 or older\) and someone who lives in or is a national of Austria or United Kingdom .*role=buyer&country=AT,GB&by=countryOfResidence,nationality and/);
  const real = by(await diagnose(await seller(ccd({ extra: { feePayer: FEE_PAYER, buyerProof: ['adult'] } })), { safeFetch }), 'accepts[0]-buyer-proof');
  assert.match(real.message, /role=buyer&network=mainnet and/, 'the page starts on testnet');
  assert.match((await ask([tie(['DK'], 'idDocIssuer')])).message, /is someone who has an identity document from Denmark /);
  assert.equal((await ask([{ residenceIn: ['AT'] }, tie(['AT'], 'nationality')])).status, 'info', 'both can be proven');
  for (const wrong of [{ countryIn: ['AT'] }, tie(['UK'], 'nationality'), tie(['AT'], 'sex'), tie(['AT'], 'constructor'), tie(['AT']), { ...tie(['AT'], 'nationality'), residenceIn: ['AT'] }, 'country-in:AT', 'nationality-in:AT']) {
    const w = await ask(['adult', wrong]);
    assert.equal(w.status, 'warn', JSON.stringify(wrong));
    assert.match(w.message, /no Concordium facilitator checks/);
  }
  for (const clash of [['eu-residence', tie(['AT'], 'countryOfResidence')], ['outside-embargo', tie(['AT'], 'countryOfResidence', 'nationality')], [tie(['AT'], 'nationality'), tie(['DE'], 'idDocIssuer')]]) {
    const w = await ask(clash);
    assert.equal(w.status, 'warn', JSON.stringify(clash));
    assert.match(w.message, /can't be proven together/);
  }
  const long = await ask([{ residenceIn: Array(900).fill('UK') }, ...Array.from({ length: 50 }, (_, i) => `fact-${i}`)]);
  assert.ok(long.message.length < 700, String(long.message.length));
  assert.match(long.message, /, 46 more, which/);
  // The code to paste keeps the rule about countries; it never quietly sells to everybody.
  for (const [want, better] of [
    [['adult', { residenceIn: ['UK', 'DE'] }], ['adult', { residenceIn: ['DE'] }]],
    [['adult', { residenceIn: ['UK'] }], ['adult', { residenceIn: ['<two-letter country code>'] }]],
    [{ facts: ['adult'], residenceIn: ['AT'] }, ['adult', { residenceIn: ['AT'] }]],
    [['eu-residence', { residenceIn: ['AT', 'CH'] }], [{ residenceIn: ['AT'] }]],
    [['outside-embargo', { residenceIn: ['AT', 'IR'] }], [{ residenceIn: ['AT'] }]],
    [[{ residenceIn: ['AT', 'DE'] }, { residenceIn: ['DE', 'SE'] }], [{ residenceIn: ['DE'] }]],
    [['rich'], ['adult']], [{ residenceIn: 'AT' }, [{ residenceIn: ['AT'] }]], [[null, 7], ['adult']],
    // A rule that isn't in a list is still a rule; odd JSON never throws.
    ['eu-residence', ['eu-residence']], [{ facts: 'outside-embargo' }, ['outside-embargo']], ['residence-in:AT', [{ residenceIn: ['AT'] }]],
    [{ facts: { residenceIn: ['AT'] } }, [{ residenceIn: ['AT'] }]], [{ residenceIn: ['DE'] }, [{ residenceIn: ['DE'] }]],
    [[{ residenceIn: [{ toString: 1 }] }], [{ residenceIn: ['<two-letter country code>'] }]], [true, ['adult']], [{}, ['adult']], [{ facts: null }, ['adult']],
    // countryIn: what may show it is the seller's choice, so an unreadable "by" is a place to fill in, never a guess.
    [['adult', tie(['UK', 'DE'], 'nationality')], ['adult', tie(['DE'], 'nationality')]],
    [['adult', { countryIn: ['AT'] }], ['adult', tie(['AT'], '<countryOfResidence, nationality or idDocIssuer>')]],
    [[tie(['AT'], 'sex', 'nationality')], [tie(['AT'], 'nationality')]],
    [{ facts: ['adult'], countryIn: ['AT'], by: ['nationality'] }, ['adult', tie(['AT'], 'nationality')]],
    [['eu-residence', tie(['AT', 'CH'], 'countryOfResidence')], [{ residenceIn: ['AT'] }]],
    [['outside-embargo', tie(['AT', 'IR'], 'countryOfResidence', 'nationality')], [tie(['AT'], 'countryOfResidence', 'nationality')]],
    [[{ residenceIn: ['AT', 'DE'] }, tie(['AT', 'SE'], 'countryOfResidence')], [{ residenceIn: ['AT'] }]],
    // A rule about residence or nationality never gets lost next to a tie about something else.
    [['adult', 'eu-residence', { residenceIn: ['AT'] }, tie(['AT', 'DE'], 'idDocIssuer')], ['adult', { residenceIn: ['AT'] }, tie(['AT', 'DE'], 'idDocIssuer')]],
    [['eu-nationality', { residenceIn: ['AT'] }, tie(['AT', 'CH'], 'nationality')], [{ residenceIn: ['AT'] }, tie(['AT'], 'nationality')]],
    [['eu-residence', 'eu-nationality', tie(['DE'], 'countryOfResidence')], ['eu-nationality', { residenceIn: ['DE'] }]],
    [['outside-embargo', tie(['AT'], 'nationality', 'idDocIssuer')], ['outside-embargo', tie(['AT'], 'idDocIssuer')]],
    [['outside-embargo', { countryIn: ['AT'] }], ['outside-embargo', tie(['AT'], '<idDocIssuer>')]],
    // Two ties: both kept where a wallet can prove both, one with a choice where it can't.
    [[tie(['AT'], 'countryOfResidence'), tie(['DE'], 'nationality')], [{ residenceIn: ['AT'] }, tie(['DE'], 'nationality')]],
    [[tie(['AT', 'DE'], 'nationality'), tie(['AT'], 'idDocIssuer')], [tie(['AT'], '<nationality or idDocIssuer>')]],
    [['eu-residence', tie(['AT'], 'countryOfResidence'), { countryIn: ['AT'] }], [{ residenceIn: ['AT'] }, tie(['AT'], '<nationality or idDocIssuer>')]],
    [['eu-nationality', { residenceIn: ['CH'] }, tie(['AT'], 'countryOfResidence', 'nationality')], [{ residenceIn: ['CH'] }, tie(['AT'], 'nationality')]],
    [[[[{ residenceIn: ['AT'] }]]], [{ residenceIn: ['AT'] }]],
    // What is still to be filled in can be proven once it is.
    [['eu-residence', tie(['UK'], 'countryOfResidence')], [{ residenceIn: ['<two-letter country code>'] }]],
    [['eu-residence', { countryIn: ['AT'] }], ['eu-residence', tie(['AT'], '<nationality or idDocIssuer>')]],
    // The words of an answer, copied into the rule.
    [['adult', 'nationality-in:AT,DE'], ['adult', tie(['AT', 'DE'], 'nationality')]], [['document-issuer-in:DK'], [tie(['DK'], 'idDocIssuer')]],
    [[tie(['AT', 'DE'], 'nationality', 'idDocIssuer'), tie(['DE'], 'nationality')], [tie(['DE'], 'nationality')]],
    [[{ residenceIn: ['UK', 'AT'] }, tie(['DE'], 'nationality')], [{ residenceIn: ['AT'] }, tie(['DE'], 'nationality')]],
  ]) assert.deepEqual(repairedBuyerProof(want), better, JSON.stringify(want));
  for (const other of ['eu-residence', 'outside-embargo', { residenceIn: ['DE'] }]) {
    const w3 = await ask([other, { residenceIn: ['AT'] }]);
    assert.equal(w3.status, 'warn');
    assert.match(w3.message, /can't be proven together/);
  }
});

test('preflight: the seller\'s proof (verified is info, broken is caution) and the buyer proof a seller asks for', async () => {
  const proven = { status: 'verified', network: 'testnet', payTo: PAY_TO, facts: ['adult', 'eu-residence'], issuer: 0, credential: 'a174', created: '2026-11-06T16:17:59.762Z' };
  const url = await seller(ccd({ network: TESTNET, extra: { feePayer: FEE_PAYER, buyerProof: ['adult'] } }));
  const r = await preflight(url, { safeFetch, concordiumProof: async () => proven });
  const line = r.reasons.find((x) => x.code === 'concordium_seller_proof');
  assert.equal(line.level, 'info');
  assert.match(line.message, /proved with zero knowledge that they are an adult \(18 or older\) and lives in the EU/);
  const ask = r.reasons.find((x) => x.code === 'concordium_buyer_proof_required');
  assert.equal(ask.level, 'info');
  assert.match(ask.message, /an adult \(18 or older\).*role=buyer/);
  assert.equal(r.signals.concordium_proof.seller.status, 'verified');
  assert.deepEqual(r.signals.concordium_proof.buyer_proof_required, [{ network: 'testnet', payTo: PAY_TO, facts: ['adult'], unknown: [] }]);
  // A proof that doesn't hold (copied from another site) is caution, as a copied badge is.
  const copied = await preflight(await seller(ccd()), { safeFetch, concordiumProof: async () => ({ status: 'invalid', reason: 'the proof is tied to https://other.example, not http://127.0.0.1' }) });
  assert.ok(copied.reasons.some((x) => x.code === 'concordium_seller_proof_invalid' && x.level === 'caution' && /tied to https:\/\/other\.example/.test(x.message)), JSON.stringify(copied.reasons));
  // A list of countries: named, with the page that makes the proof; two rules about the country of residence: caution.
  const listed = await preflight(await seller(ccd({ network: TESTNET, extra: { feePayer: FEE_PAYER, buyerProof: ['adult', { residenceIn: ['SE', 'AT'] }] } })), { safeFetch });
  assert.match(listed.reasons.find((x) => x.code === 'concordium_buyer_proof_required').message, /an adult \(18 or older\) and living in Austria or Sweden .*role=buyer&residence=AT,SE and/);
  assert.deepEqual(listed.signals.concordium_proof.buyer_proof_required[0].facts, ['adult', 'residence-in:AT,SE']);
  const clash = await preflight(await seller(ccd({ network: TESTNET, extra: { feePayer: FEE_PAYER, buyerProof: ['eu-residence', { residenceIn: ['AT'] }] } })), { safeFetch });
  assert.ok(clash.reasons.some((x) => x.code === 'concordium_buyer_proof_unknown' && x.level === 'caution' && /proven together/.test(x.message)));
  assert.ok(!clash.reasons.some((x) => x.code === 'concordium_buyer_proof_required'));
  // Facts no facilitator checks: caution.
  const odd = await preflight(await seller(ccd({ extra: { feePayer: FEE_PAYER, buyerProof: ['rich'] } })), { safeFetch });
  assert.ok(odd.reasons.some((x) => x.code === 'concordium_buyer_proof_unknown' && x.level === 'caution'));
  // No proof served, Concordium's services unreachable, or no Concordium option: nothing added.
  for (const p of [null, { status: 'not-read', reason: 'verifier down' }]) {
    const q = await preflight(await seller(ccd()), { safeFetch, concordiumProof: async () => p });
    assert.ok(!q.reasons.some((x) => x.code.startsWith('concordium_')), JSON.stringify(q.reasons));
    assert.equal(q.signals.concordium_proof, undefined);
  }
  // The real check against a seller that serves no proof: nothing changes.
  const real = await preflight(await seller(ccd()), { safeFetch, concordium: true });
  assert.ok(!real.reasons.some((x) => x.code.startsWith('concordium_seller')), JSON.stringify(real.reasons));
});
