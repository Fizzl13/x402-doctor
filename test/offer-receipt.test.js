// Standard x402 receipts (lib/offer-receipt.js): the settle hook, the switch, the did:web document.
const test = require('node:test');
const assert = require('node:assert/strict');
const { verifyReceiptSignatureEIP712 } = require('@x402/extensions/offer-receipt');
const { createSigner } = require('../lib/receipt');
const { enabled, createReceiptExtension, declareReceipts, didDocument, resourceUrlOf, didWeb } = require('../lib/offer-receipt');

const env = { RECEIPT_SIGNER_SECRET: 'offer-receipt-test-secret-0123456789abcdef', PQ_SIGNER_SEED: '' };
const signer = createSigner(env, { pq: null });
const ctx = (result, url = 'https://x402-doctor.fizzl.eu/api/v1/preflight?url=https%3A%2F%2Fa.example') => ({
  result,
  transportContext: { request: { adapter: { getUrl: () => url } } },
});
const PAYER = '0x857b06519E91e3A54538791bDbb0E22373e36b66';

test('settled payment: a receipt verifiable with the x402 SDK, by the receipt signer, without the query', async () => {
  const ext = createReceiptExtension(signer, { publicUrl: 'https://x402-doctor.fizzl.eu' });
  const out = await ext.enrichSettlementResponse({}, ctx({ success: true, payer: PAYER, network: 'eip155:8453', transaction: '0xabc' }));
  const { receipt } = out.info;
  assert.equal(receipt.payload.resourceUrl, 'https://x402-doctor.fizzl.eu/api/v1/preflight');
  assert.equal(receipt.payload.transaction, '0xabc');
  assert.equal(receipt.payload.version, 1);
  const v = await verifyReceiptSignatureEIP712(receipt);
  assert.equal(v.signer.toLowerCase(), signer.address.toLowerCase());
  // Changing a field breaks it.
  const tampered = await verifyReceiptSignatureEIP712({ ...receipt, payload: { ...receipt.payload, payer: '0x0000000000000000000000000000000000000001' } });
  assert.notEqual(tampered.signer.toLowerCase(), signer.address.toLowerCase());
});

test('no receipt for a failed settle, no payer, or a network that is not CAIP-2', async () => {
  const ext = createReceiptExtension(signer, { publicUrl: 'https://x402-doctor.fizzl.eu' });
  assert.equal(await ext.enrichSettlementResponse({}, ctx({ success: false, payer: PAYER, network: 'eip155:8453' })), undefined);
  assert.equal(await ext.enrichSettlementResponse({}, ctx({ success: true, network: 'eip155:8453' })), undefined);
  assert.equal(await ext.enrichSettlementResponse({}, ctx({ success: true, payer: PAYER, network: 'base' })), undefined);
  // Solana and other CAIP-2 networks get one too (EIP-712 here is only a signing format: chainId 1).
  const sol = await ext.enrichSettlementResponse({}, ctx({ success: true, payer: 'ATWJ82T8nRdQwZnaysB68N5EpaSvLRsQP4h6eWmaJBH9', network: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp', transaction: 'sig' }));
  assert.equal(sol.info.receipt.payload.network, 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp');
});

test('switch: needs a signer, OFFER_RECEIPT=off turns it off', () => {
  assert.equal(enabled(env, signer), true);
  assert.equal(enabled({ ...env, OFFER_RECEIPT: 'off' }, signer), false);
  assert.equal(enabled(env, null), false);
  assert.equal(createSigner({}), null, 'no secret, no signer');
});

test('the 402 declaration names the did:web signer and carries no offers', () => {
  const d = declareReceipts('https://buy.fizzl.eu');
  assert.deepEqual(d, { 'offer-receipt': { info: { receipt: { format: 'eip712', signer: 'did:web:buy.fizzl.eu#receipt-signer' } } } });
  assert.ok(JSON.stringify(d).length < 120, 'small: the 402 travels base64 in a header');
});

test('did:web document lists current and retired signers as EIP-155 accounts; a port is percent-encoded', () => {
  const doc = didDocument('https://x402-doctor.fizzl.eu', { signers: [{ address: '0xAbC0000000000000000000000000000000000001', status: 'current' }, { address: '0xdef0000000000000000000000000000000000002', status: 'retired' }] });
  assert.equal(doc.id, 'did:web:x402-doctor.fizzl.eu');
  assert.equal(doc.verificationMethod[0].id, 'did:web:x402-doctor.fizzl.eu#receipt-signer');
  assert.equal(doc.verificationMethod[1].blockchainAccountId, 'eip155:1:0xdef0000000000000000000000000000000000002');
  assert.deepEqual(doc.assertionMethod, doc.verificationMethod.map((m) => m.id));
  assert.equal(didDocument('https://x402-doctor.fizzl.eu', null).verificationMethod.length, 0);
  assert.equal(didWeb('http://127.0.0.1:4021'), 'did:web:127.0.0.1%3A4021');
  assert.equal(resourceUrlOf('not a url'), null);
});

test('a payment on the hosting address gets a receipt that names the public host (Q105 review)', async () => {
  const ext = createReceiptExtension(signer, { publicUrl: 'https://buy.fizzl.eu' });
  const out = await ext.enrichSettlementResponse({}, ctx({ success: true, payer: PAYER, network: 'eip155:8453', transaction: '0xabc' }, 'https://fizzl-buy-production.up.railway.app/v1/buy?q=1'));
  assert.equal(out.info.receipt.payload.resourceUrl, 'https://buy.fizzl.eu/v1/buy');
  const other = await ext.enrichSettlementResponse({}, ctx({ success: true, payer: PAYER, network: 'eip155:8453', transaction: '0xabc' }, 'https://status.fizzl.eu/v1/buy'));
  assert.equal(other.info.receipt.payload.resourceUrl, 'https://status.fizzl.eu/v1/buy', 'a host that is not a hosting address keeps its own name, as its 402 does');
});
