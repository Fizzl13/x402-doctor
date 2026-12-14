'use strict';

// Writes one Solana Attestation Service record per checked x402 purchase: the payment as settled, and whether the
// seller delivered. The reading side is lib/sas-reputation.js; scripts/metaplex-devnet/sas.mjs is the same record
// built with sas-lib (devnet). This file builds the CreateAttestation instruction itself, so the server needs no
// second @solana/kit version (sas-lib 1.0.10 wants kit 5, the server runs kit 8).
//
// OFF unless SAS_ATTEST=on AND the issuer key, credential and schema are set:
//   SAS_ATTEST=on
//   SAS_ISSUER_KEY        the credential's authority, a JSON byte array (Frits sets it on Render; never in git)
//   SAS_PAYER_KEY         optional: another key that pays fee and rent (default: the issuer)
//   SAS_CREDENTIAL        the issuer's credential PDA ("Fizzl")
//   SAS_SCHEMA            its x402-purchase v1 schema PDA
//   SAS_RPC_URL           where to send (default: mainnet-beta)
//   SAS_ATTEST_DAILY_MAX  attestations per UTC day (default 50): each one costs the issuer ~0.0025 SOL of rent, so a
//                         flood of cheap purchases can't drain it
// The issuer pays the fee and the rent. A failure is logged and never fails the purchase.
const crypto = require('node:crypto');
const {
  AccountRole, address, appendTransactionMessageInstructions, createKeyPairSignerFromBytes, createSolanaRpc,
  createTransactionMessage, getAddressDecoder, getAddressEncoder, getBase64EncodedWireTransaction, getProgramDerivedAddress,
  getSignatureFromTransaction, pipe, setTransactionMessageFeePayerSigner, setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
} = require('@solana/kit');
const { FIELDS, SAS_PROGRAM } = require('./sas-reputation');

const SYSTEM_PROGRAM = '11111111111111111111111111111111';
const CREATE_ATTESTATION = 6; // sas-lib CREATE_ATTESTATION_DISCRIMINATOR
const addressEncoder = getAddressEncoder();
const addressDecoder = getAddressDecoder();

// The nonce: sha256(payment tx) as an address, so the payment's record is findable and can exist only once.
const nonceFor = (paymentTx) => addressDecoder.decode(crypto.createHash('sha256').update(String(paymentTx)).digest());

function serialize(purchase) {
  const parts = [];
  for (const [name, type] of FIELDS) {
    const v = purchase[name];
    if (type === 'string') {
      const b = Buffer.from(String(v ?? ''), 'utf8');
      const len = Buffer.alloc(4); len.writeUInt32LE(b.length); parts.push(len, b);
    } else if (type === 'u64') { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(v)); parts.push(b); }
    else if (type === 'i64') { const b = Buffer.alloc(8); b.writeBigInt64LE(BigInt(v)); parts.push(b); }
    else if (type === 'u16') { const b = Buffer.alloc(2); b.writeUInt16LE(Number(v)); parts.push(b); }
    else if (type === 'bool') parts.push(Buffer.from([v ? 1 : 0]));
  }
  return Buffer.concat(parts);
}

async function attestationPda({ credential, schema, nonce }) {
  const [pda] = await getProgramDerivedAddress({
    programAddress: address(SAS_PROGRAM),
    seeds: [Buffer.from('attestation'), addressEncoder.encode(credential), addressEncoder.encode(schema), addressEncoder.encode(nonce)],
  });
  return pda;
}

// The CreateAttestation instruction (sas-lib generated/instructions/createAttestation.js): u8 6, nonce, u32-prefixed
// data, i64 expiry; accounts payer (w,s), authority (s), credential, schema, attestation (w), system program.
function createAttestationInstruction({ payer, authority, credential, schema, attestation, nonce, data, expiry = 0n }) {
  const len = Buffer.alloc(4); len.writeUInt32LE(data.length);
  const exp = Buffer.alloc(8); exp.writeBigInt64LE(BigInt(expiry));
  return {
    programAddress: address(SAS_PROGRAM),
    accounts: [
      { address: payer.address, role: AccountRole.WRITABLE_SIGNER, signer: payer },
      { address: authority.address, role: AccountRole.READONLY_SIGNER, signer: authority },
      { address: address(credential), role: AccountRole.READONLY },
      { address: address(schema), role: AccountRole.READONLY },
      { address: attestation, role: AccountRole.WRITABLE },
      { address: address(SYSTEM_PROGRAM), role: AccountRole.READONLY },
    ],
    data: new Uint8Array(Buffer.concat([Buffer.from([CREATE_ATTESTATION]), Buffer.from(addressEncoder.encode(nonce)), len, data, exp])),
  };
}

function parseKey(raw) {
  const arr = JSON.parse(String(raw));
  if (!Array.isArray(arr) || arr.length !== 64) throw new Error('SAS_ISSUER_KEY must be a JSON array of 64 bytes');
  return Uint8Array.from(arr);
}

function createAttester({ env = process.env, rpc: rpcOverride = null, now = () => Date.now(), log = console } = {}) {
  const on = env.SAS_ATTEST === 'on' && env.SAS_ISSUER_KEY && env.SAS_CREDENTIAL && env.SAS_SCHEMA;
  if (!on) return { enabled: false, attest: async () => ({ ok: false, reason: 'off' }), maybeAttest: () => {} };
  const rpc = rpcOverride || createSolanaRpc(env.SAS_RPC_URL || 'https://api.mainnet-beta.solana.com');
  const credential = env.SAS_CREDENTIAL;
  const schema = env.SAS_SCHEMA;
  const dailyMax = Number(env.SAS_ATTEST_DAILY_MAX || 50);
  const issuerReady = createKeyPairSignerFromBytes(parseKey(env.SAS_ISSUER_KEY));
  const payerReady = env.SAS_PAYER_KEY ? createKeyPairSignerFromBytes(parseKey(env.SAS_PAYER_KEY)) : issuerReady;
  let day = '';
  let count = 0;
  let queue = Promise.resolve();

  async function attest(purchase) {
    const today = new Date(now()).toISOString().slice(0, 10);
    if (today !== day) { day = today; count = 0; }
    if (count >= dailyMax) return { ok: false, reason: 'daily_max' };
    count += 1;
    const issuer = await issuerReady;
    const payer = await payerReady;
    const nonce = nonceFor(purchase.payment_tx);
    const attestation = await attestationPda({ credential, schema, nonce });
    const existing = await rpc.getAccountInfo(attestation, { encoding: 'base64', dataSlice: { offset: 0, length: 0 } }).send();
    if (existing.value) return { ok: true, attestation, existed: true };
    const ix = createAttestationInstruction({ payer, authority: issuer, credential, schema, attestation, nonce, data: serialize(purchase) });
    const { value: blockhash } = await rpc.getLatestBlockhash({ commitment: 'confirmed' }).send();
    const message = pipe(
      createTransactionMessage({ version: 0 }),
      (m) => setTransactionMessageFeePayerSigner(payer, m),
      (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash, m),
      (m) => appendTransactionMessageInstructions([ix], m),
    );
    const signed = await signTransactionMessageWithSigners(message);
    const signature = getSignatureFromTransaction(signed);
    await rpc.sendTransaction(getBase64EncodedWireTransaction(signed), { encoding: 'base64', preflightCommitment: 'confirmed' }).send();
    return { ok: true, attestation, signature };
  }

  // Fire and forget, one at a time: the purchase has already been answered.
  function maybeAttest(purchase) {
    queue = queue.then(() => attest(purchase)).then((r) => {
      if (r.ok) log.log?.(`[sas] attested ${purchase.payment_tx.slice(0, 12)}… as ${r.attestation}${r.existed ? ' (existed)' : ''}`);
      else log.warn?.(`[sas] not attested: ${r.reason}`);
    }).catch((err) => log.warn?.(`[sas] attestation failed: ${err.message}`));
    return queue;
  }

  return { enabled: true, attest, maybeAttest, credential, schema };
}

module.exports = { createAttester, createAttestationInstruction, attestationPda, serialize, nonceFor, CREATE_ATTESTATION };
